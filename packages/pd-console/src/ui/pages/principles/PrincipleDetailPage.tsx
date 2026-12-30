import { useState, useEffect, useCallback, useRef } from "react";
import { useParams, useNavigate, useLocation, useOutletContext, Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Activity, ChevronDown, Layers, Target } from "lucide-react";
import { FollowUp } from "./FollowUp.js";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { Button } from "../../components/ui/button.js";
import {
  fetchPrincipleDetail,
  fetchApprovalsGrouped,
  fetchLifecycleMetrics,
  fetchPrincipleTrajectory,
  fetchPrincipleGovernance,
  fetchPrincipleReceipts,
  fetchEvidenceAudit,
  fetchOwnerDecisionView,
  disableActivation,
  fetchAlwaysOnPins,
  setPrincipleAlwaysOnPin,
  subscribeAlwaysOnPinsChanged,
} from "../../api.js";
import { ApprovalSubjectReading } from "../focus/ApprovalSubjectReading.js";
import type { PrincipleReceiptsData, EvidenceAuditData } from "../../api.js";
import type { OwnerDecisionViewCore, Action as OwnerAction } from "@principles/core/runtime";
import { ReceiptCoverageDisclosure, getReceiptSourceStatusLabelKey } from "../../components/receipts/ReceiptCoverageDisclosure.js";
import { formatDate } from "../../utils/format-date.js";
import { localizeAggregatedBlocker } from "../../utils/blocker-localization.js";
import { groupByReasonCode, formatGroupedReasonLine } from "../../utils/attention-presentation.js";
import { splitReadingTitleBody, truncateByCodePoints } from "../../utils/reading-layout.js";
import type { OwnerGovernanceView } from '@principles/core/runtime';
import type {
  PrincipleDetail,
  PrincipleDetailData,
  ApprovalGroup,
  ApprovalsGroupedData,
  LifecycleMetricsData,
  TrajectoryData,
  TrajectoryStageData,
} from "../../api.js";

// ── Runtime validation (H section) ──────────────────────────────────────────
function isString(v: unknown): v is string {
  return typeof v === "string";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function safeStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isString);
}

/**
 * Validate and normalize a PrincipleDetail from untrusted network data.
 * Returns a normalized object with safe defaults for all fields the page
 * actually accesses. Never returns null for individual fields — only for
 * completely unparseable top-level structures.
 */
function validatePrincipleDetail(data: unknown): PrincipleDetailData | null {
  if (!isRecord(data)) return null;
  if (!Object.hasOwn(data, "principle") || !isRecord(data.principle)) return null;
  const raw = data.principle;

  // Required fields — fail loud if missing
  if (!Object.hasOwn(raw, "id") || !isString(raw.id)) return null;
  if (!Object.hasOwn(raw, "text") || !isString(raw.text)) return null;
  if (!Object.hasOwn(raw, "status") || !isString(raw.status)) return null;

  // Normalize fields the page accesses with safe defaults
  const normalized: Record<string, unknown> = {
    ...raw,
    triggerPattern: typeof raw.triggerPattern === "string" ? raw.triggerPattern : "",
    action: typeof raw.action === "string" ? raw.action : "",
    derivedFromPainIds: safeStringArray(raw.derivedFromPainIds),
    rules: Array.isArray(raw.rules) ? raw.rules : [],
  };

  return { principle: normalized } as unknown as PrincipleDetailData;
}

function validateApprovalsGrouped(data: unknown): ApprovalsGroupedData | null {
  if (!isRecord(data)) return null;
  if (!Object.hasOwn(data, "groups") || !Array.isArray(data.groups)) return null;
  for (const g of data.groups) {
    if (!isRecord(g)) return null;
    if (!Object.hasOwn(g, "principleId") || !isString(g.principleId)) return null;
    if (!Object.hasOwn(g, "status") || !isString(g.status)) return null;
    if (!Object.hasOwn(g, "records") || !Array.isArray(g.records)) return null;
    for (const r of g.records) {
      if (!isRecord(r)) return null;
      if (!Object.hasOwn(r, "id") || !isString(r.id)) return null;
      if (!Object.hasOwn(r, "channel") || !isString(r.channel)) return null;
    }
  }
  return data as unknown as ApprovalsGroupedData;
}

function validateLifecycleMetrics(data: unknown): LifecycleMetricsData | null {
  if (!isRecord(data)) return null;
  if (!Object.hasOwn(data, "adherence") || !isRecord(data.adherence)) return null;
  const a = data.adherence;
  if (!Object.hasOwn(a, "insufficientData") || typeof a.insufficientData !== "boolean") return null;
  if (!Object.hasOwn(a, "note") || !isString(a.note)) return null;
  // rate can be number or null
  if (Object.hasOwn(a, "rate") && a.rate !== null && typeof a.rate !== "number") return null;
  if (!Object.hasOwn(data, "ruleMetrics") || !Array.isArray(data.ruleMetrics)) return null;
  return data as unknown as LifecycleMetricsData;
}

// ── Trajectory stage labels (i18n key mapping) ─────────────────────────────
const STAGE_LABEL_KEYS: Record<string, string> = {
  evidence: "principles.detail.stageEvidence",
  diagnosis: "principles.detail.stageDiagnosis",
  proposal: "principles.detail.stageProposal",
  review: "principles.detail.stageReview",
  deploy: "principles.detail.stageDeploy",
  behavior: "principles.detail.stageBehavior",
};

// ── Component ───────────────────────────────────────────────────────────────
// SPEC-PD-UIUX-001 R1: the headline must agree with BOTH verified counts.
//   effect>0            → effect headline (records exist; no permanence claim)
//   effect=0,presence>0 → "injections recorded, no effect records yet"
//   effect=0,presence=0 → "nothing observed within the current retention window"
// Presence is never inferred from approval/activation, and effect is never
// inferred from presence — the degraded branch (status≠ok) handles
// "cannot be confirmed" separately.
export function getReceiptPresentation(effectCount: number, presenceCount: number): {
  headlineKey: 'principles.detail.receipts.headline' | 'principles.detail.receipts.headlinePresence' | 'principles.detail.receipts.headlineNone';
  /** effect>0 且 presence=0 — effects exist without any presence records; note it, never fabricate presence. */
  presenceMissing: boolean;
  showZeroEffectExplanation: boolean;
} {
  if (effectCount > 0) {
    return {
      headlineKey: 'principles.detail.receipts.headline',
      presenceMissing: presenceCount === 0,
      showZeroEffectExplanation: false,
    };
  }
  if (presenceCount > 0) {
    return {
      headlineKey: 'principles.detail.receipts.headlinePresence',
      presenceMissing: false,
      showZeroEffectExplanation: true,
    };
  }
  return {
    headlineKey: 'principles.detail.receipts.headlineNone',
    presenceMissing: false,
    showZeroEffectExplanation: true,
  };
}

// ── Governance control gating (PRI-582) ─────────────────────────────────────
// Kept as an exported pure function (tested) describing the LEGACY governance
// summary card's display state. Since Owner Decision Experience v1
// (SPEC §8/Phase C) it NO LONGER decides Owner-facing action eligibility —
// that is the backend OwnerDecisionViewCore's available_actions.
export type GovernanceControlBlock =
  | { source: 'server'; reason: string; nextAction?: string }
  | { source: 'i18n'; reasonKey: string; nextActionKey?: string };

export const GOVERNANCE_BLOCK_I18N_KEYS = {
  recoveryReason: 'principles.detail.governance.reason.recovery_required',
  recoveryNextAction: 'principles.detail.governance.next.inspect_recovery',
  noDecisionReason: 'principles.detail.governance.actionsNotAuthorized',
  nextActionLabel: 'principles.detail.governance.nextActionLabel',
} as const;

/**
 * Returns `null` when decision controls may render; otherwise the reason they
 * must stay hidden.
 */
export function deriveGovernanceControlBlock(input: {
  governance: { attention: { primary: 'none' | 'owner_required' | 'recovery_required' } } | null;
  governanceUnavailable: { reason: string; nextAction?: string } | null;
}): GovernanceControlBlock | null {
  const { governance, governanceUnavailable } = input;

  if (governance === null) {
    // Flag-off keeps the pre-projection experience: controls stay available and
    // no blocked notice is shown (ERR-102: disabled ≠ unavailable).
    if (governanceUnavailable === null) return null;
    return governanceUnavailable.nextAction === undefined
      ? { source: 'server', reason: governanceUnavailable.reason }
      : { source: 'server', reason: governanceUnavailable.reason, nextAction: governanceUnavailable.nextAction };
  }

  if (governance.attention.primary === 'owner_required') return null;

  if (governance.attention.primary === 'recovery_required') {
    return {
      source: 'i18n',
      reasonKey: GOVERNANCE_BLOCK_I18N_KEYS.recoveryReason,
      nextActionKey: GOVERNANCE_BLOCK_I18N_KEYS.recoveryNextAction,
    };
  }

  return { source: 'i18n', reasonKey: GOVERNANCE_BLOCK_I18N_KEYS.noDecisionReason };
}

// ── Owner Decision helpers (Owner Decision Experience v1) ───────────────────

/** Narrative fields render as items; unknown carries its owner-facing reason. */
export type NarrativeRender =
  | { status: 'known'; texts: string[] }
  | { status: 'unknown'; reason: string };

export function narrativeTexts(field: { status: string } & Record<string, unknown>): NarrativeRender {
  if (field.status === 'known' && Array.isArray(field.value)) {
    const texts: string[] = [];
    for (const item of field.value) {
      if (isRecord(item) && isString(item.text)) texts.push(item.text);
    }
    return { status: 'known', texts };
  }
  const reason = isRecord(field.reason) && isString(field.reason.ownerText) ? field.reason.ownerText : '';
  return { status: 'unknown', reason };
}

/** Resolves the concrete mutation target id for an action (never from URL). */
export function actionTargetId(action: { targetRefs: Array<{ kind: string; id: string }> }, kind: 'approval' | 'activation'): string | null {
  const ref = action.targetRefs.find((target) => target.kind === kind);
  return ref?.id ?? null;
}

// Codex review P2 fix (localization): the decision panel's CHROME (action
// labels, next action, blocker headline) localizes in the client via stable
// semantic codes; narrative CONTENT (artifact-derived text) stays in its
// source language — the model-generated material cannot be translated by a
// key lookup, so a full locale-carried response remains a follow-up.
const ACTION_LABEL_KEY: Record<string, string> = {
  approve: 'principles.detail.ownerDecision.actionLabel.approve',
  reject: 'principles.detail.ownerDecision.actionLabel.reject',
  edit_approval: 'principles.detail.ownerDecision.actionLabel.edit_approval',
  disable: 'principles.detail.ownerDecision.actionLabel.disable',
};

export function localizeActionLabel(action: { semantic: string; label: string }, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const key = ACTION_LABEL_KEY[action.semantic];
  if (key === undefined) return action.label;
  const localized = t(key, { defaultValue: '' });
  return localized === '' ? action.label : localized;
}

export function localizeNextAction(code: string, ownerText: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const localized = t(`principles.detail.ownerDecision.next.${code}`, { defaultValue: '' });
  return localized === '' ? ownerText : localized;
}

const DECISION_STATE_LABEL_KEY: Record<OwnerDecisionViewCore['decisionState'], string> = {
  needs_owner_decision: 'principles.detail.ownerDecision.state.needs_owner_decision',
  processing: 'principles.detail.ownerDecision.state.processing',
  blocked: 'principles.detail.ownerDecision.state.blocked',
  recovery_needed: 'principles.detail.ownerDecision.state.recovery_needed',
  decided: 'principles.detail.ownerDecision.state.decided',
  no_action: 'principles.detail.ownerDecision.state.no_action',
};

export function PrincipleDetailPage() {
  const { t, i18n } = useTranslation("pages");
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const refreshCatalog = useOutletContext<(() => void) | undefined>();
  const navigationState: unknown = location.state;
  const requestedReturn: unknown = navigationState !== null && typeof navigationState === 'object' && Object.hasOwn(navigationState, 'returnTo') ? Reflect.get(navigationState, 'returnTo') : null;
  const returnTo = typeof requestedReturn === 'string' && (requestedReturn === '/focus' || requestedReturn.startsWith('/focus?') || requestedReturn === '/workbench' || requestedReturn.startsWith('/workbench?'))
    ? requestedReturn
    : `/principles${location.search}`;
  const readerHeading = useRef<HTMLHeadingElement>(null);
  const focusedId = useRef<string | undefined>(undefined);

  const [principle, setPrinciple] = useState<PrincipleDetail | null>(null);
  const [approvalGroup, setApprovalGroup] = useState<ApprovalGroup | null>(null);
  const [approvalGroupUnavailable, setApprovalGroupUnavailable] = useState(false);
  const [lifecycle, setLifecycle] = useState<LifecycleMetricsData | null>(null);
  const [trajectory, setTrajectory] = useState<TrajectoryData | null>(null);
  const [governance, setGovernance] = useState<OwnerGovernanceView | null>(null);
  const [governanceUnavailable, setGovernanceUnavailable] = useState<{ reason: string; nextAction?: string } | null>(null);
  const [ownerDecision, setOwnerDecision] = useState<OwnerDecisionViewCore | null>(null);
  const [ownerDecisionUnavailable, setOwnerDecisionUnavailable] = useState<{ reason: string } | null>(null);
  const [receipts, setReceipts] = useState<PrincipleReceiptsData | null>(null);
  // PD v2 Phase 1: normalized intervention evidence audit (ADR-0027) — the
  // four-query read stays a separate surface from the legacy receipt history.
  const [evidenceAudit, setEvidenceAudit] = useState<EvidenceAuditData | null>(null);
  const [loadingEvidenceKind, setLoadingEvidenceKind] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const detailEpoch = useRef(0);

  // Decision action state — driven by backend available_actions only.
  const [pendingAction, setPendingAction] = useState<OwnerAction | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [newArtifactId, setNewArtifactId] = useState("");
  const [approveNote, setApproveNote] = useState("");
  const [actionLoading, setActionLoading] = useState(false);

  // Evidence ID copy state (Wave 6: stop showing raw UUIDs as primary content)
  const [evidenceCopied, setEvidenceCopied] = useState(false);
  const [evidenceExpanded, setEvidenceExpanded] = useState(false);
  // SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 §6.3: always-on pin state (fail-open on read error)
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => new Set());
  const [pinSoftLimit, setPinSoftLimit] = useState(8);
  const [pinBusy, setPinBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchAlwaysOnPins()
      .then((res) => {
        if (cancelled || !res.success || !res.data) return;
        setPinnedIds(new Set(res.data.alwaysOnPrincipleIds));
        setPinSoftLimit(res.data.softLimit);
      })
      .catch(() => {
        // fail-open: never block detail view if always-on pins cannot load
      });
    const unsubscribe = subscribeAlwaysOnPinsChanged(({ alwaysOnPrincipleIds, softLimit }) => {
      if (cancelled) return;
      setPinnedIds(new Set(alwaysOnPrincipleIds));
      setPinSoftLimit(softLimit);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [id]);

  const handleToggleAlwaysOn = useCallback(async () => {
    if (!id || pinBusy) return;
    const nextPinned = !pinnedIds.has(id);
    setPinBusy(true);
    try {
      const res = await setPrincipleAlwaysOnPin(id, nextPinned);
      if (!res.success) {
        toast.error(t("principles.alwaysOnPinFailed", { reason: res.error }));
        return;
      }
      if (!res.data) {
        toast.error(t("principles.alwaysOnPinFailed", { reason: "" }));
        return;
      }
      setPinnedIds(new Set(res.data.alwaysOnPrincipleIds));
      setPinSoftLimit(res.data.softLimit);
      refreshCatalog?.();
    } catch (err) {
      toast.error(t("principles.alwaysOnPinFailed", {
        reason: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setPinBusy(false);
    }
  }, [id, pinBusy, pinnedIds, refreshCatalog, t]);

  // Fetch data
  const loadData = useCallback(async () => {
    if (!id) return;
    const epoch = ++detailEpoch.current;
    setLoading(true);
    setLoadingEvidenceKind(null);
    setError(null);
    setApprovalGroup(null); // Clear previous approval group to prevent stale actionability (P1)
    setApprovalGroupUnavailable(false);
    setGovernance(null);
    setGovernanceUnavailable(null);
    setOwnerDecision(null);
    setOwnerDecisionUnavailable(null);
    setReceipts(null);
    setEvidenceAudit(null);
    try {
      const [pResult, aResult, lResult, tResult, gResult, dResult, rResult, eResult] = await Promise.all([
        fetchPrincipleDetail(id),
        fetchApprovalsGrouped(),
        fetchLifecycleMetrics(id),
        fetchPrincipleTrajectory(id),
        fetchPrincipleGovernance(id),
        fetchOwnerDecisionView(id),
        fetchPrincipleReceipts(id),
        fetchEvidenceAudit('principle', id),
      ]);
      if (epoch !== detailEpoch.current) return;

      if (!pResult.success) {
        setError(pResult.error ?? "Failed to load principle");
        return;
      }

      const pData = validatePrincipleDetail(pResult.data);
      if (!pData || pData.principle.id !== id) {
        setError("Invalid principle data received");
        return;
      }
      setPrinciple(pData.principle);

      const aData = aResult.success ? validateApprovalsGrouped(aResult.data) : null;
      if (aData) {
        const group = aData.groups.find((g) => g.principleId === id);
        setApprovalGroup(group ?? null);
      } else {
        setApprovalGroup(null);
        // The grouped list is the only source of pending approval records here;
        // swallowing the failure would hide the decision surface without a word.
        setApprovalGroupUnavailable(true);
      }

      const lData = lResult.success ? validateLifecycleMetrics(lResult.data) : null;
      setLifecycle(lData);

      // Trajectory — validated at request layer via validateTrajectoryData
      if (tResult.success && tResult.data) {
        setTrajectory(tResult.data);
      } else {
        setTrajectory(null);
      }

      if (gResult.success && gResult.data) {
        setGovernance(gResult.data);
      } else if (!gResult.success && gResult.reason !== 'feature_disabled') {
        setGovernanceUnavailable({ reason: gResult.error, ...(gResult.nextAction === undefined ? {} : { nextAction: gResult.nextAction }) });
      }

      // Owner Decision Experience v1: the canonical first layer. feature_disabled
      // mirrors the governance flag-off path (no owner-decision data, no error).
      if (dResult.success && dResult.data) {
        setOwnerDecision(dResult.data);
      } else if (!dResult.success && dResult.reason !== 'feature_disabled') {
        setOwnerDecisionUnavailable({ reason: dResult.error });
      }

      // PRI-533: receipt history (degraded carries reason + nextAction)
      if (rResult.success && rResult.data) {
        setReceipts(rResult.data);
      } else {
        setReceipts(null);
      }

      // PD v2 Phase 1: evidence audit (degraded carries reason + nextAction)
      if (eResult.success && eResult.data) {
        setEvidenceAudit(eResult.data);
      } else {
        setEvidenceAudit(null);
      }
    } catch (err) {
      if (epoch !== detailEpoch.current) return;
      setError(err instanceof Error ? err.message : "Unknown error");
      setApprovalGroup(null);
      setApprovalGroupUnavailable(true);
    } finally {
      if (epoch === detailEpoch.current) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setPendingAction(null); setRejectReason(''); setNewArtifactId(''); setApproveNote(''); setActionLoading(false);
    void loadData();
    return () => { detailEpoch.current++; };
  }, [loadData]);
  useEffect(() => {
    if (id === undefined || loading || error || principle?.id !== id || focusedId.current === id) return;
    // Only an IN-APP catalog selection moves reading focus to the title. A cold
    // load or hash deep link keeps document focus untouched so the skip link
    // remains the first Tab stop (SPEC-PD-UIUX-001 R4).
    const active = document.activeElement;
    if (!active?.matches('.principle-catalog a[aria-current="page"]')) return;
    focusedId.current = id;
    readerHeading.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [id, loading, error, principle]);

  const loadOlderEvidence = async (kind: EvidenceAuditData["deliveries"][number]["kind"]): Promise<void> => {
    if (!id || !evidenceAudit || loadingEvidenceKind) return;
    const page = evidenceAudit.pages[kind];
    if (!page.hasMore || !page.nextCursor) return;
    setLoadingEvidenceKind(kind);
    const epoch = detailEpoch.current;
    try {
      const result = await fetchEvidenceAudit('principle', id, { kind, after: page.nextCursor });
      if (epoch !== detailEpoch.current) return;
      if (!result.success || !result.data) return;
      if (result.data.status !== 'ok') {
        toast.error(result.data.reason ?? t("principles.detail.evidenceLoadFailed"));
        return;
      }
      const section = kind === 'delivery' ? 'deliveries'
        : kind === 'application' ? 'applications'
        : kind === 'behavior_episode' ? 'episodes'
        : kind === 'effect' ? 'effects' : 'outcomes';
      setEvidenceAudit((current) => current === null ? current : ({
        ...current,
        [section]: [...current[section], ...result.data[section]],
        pages: { ...current.pages, [kind]: result.data.pages[kind] },
        unresolvedReferences: [...new Map([...current.unresolvedReferences, ...result.data.unresolvedReferences]
          .map((entry) => [`${entry.evidenceId}:${entry.field}:${entry.missingKey}`, entry])).values()],
      }));
    } catch (err) {
      if (epoch !== detailEpoch.current) return;
      toast.error(err instanceof Error ? err.message : t("principles.detail.evidenceLoadFailed"));
    } finally {
      if (epoch === detailEpoch.current) setLoadingEvidenceKind(null);
    }
  };

  // ── Owner decision actions (SPEC §8.4: mutation service is the authority) ─
  // The view's actions are advisory; every submission goes through the real
  // mutation service. On failure: show the service reason, invalidate stale
  // actions, re-GET the view. Never auto-retry a mutation.
  const submitOwnerAction = async (action: OwnerAction): Promise<void> => {
    if (actionLoading) return;
    if (action.semantic !== 'disable') return;
    setActionLoading(true);
    const epoch = detailEpoch.current;
    try {
      let failed = false;
      let failureDetail = '';
      const settle = (result: { success: boolean; error?: string; nextAction?: string }): void => {
        if (!result.success) {
          failed = true;
          failureDetail = `${result.error ?? ''}${result.nextAction ? ` ${result.nextAction}` : ''}`.trim();
        }
      };
      if (action.semantic === 'disable') {
        const activationId = actionTargetId(action, 'activation');
        if (activationId === null) {
          toast.error(t("principles.detail.ownerDecision.invalidTarget", { defaultValue: "动作目标缺失，无法提交。" }));
          return;
        }
        settle(await disableActivation(activationId));
      } else {
        return; // unknown semantics are never rendered; belt-and-suspenders
      }
      if (epoch !== detailEpoch.current) return;
      if (!failed) {
        toast.success(t("principles.detail.ownerDecision.actionDone", { defaultValue: "操作已提交。" }));
        refreshCatalog?.();
      } else {
        // SPEC §8.4: surface the service's real refusal reason and let the
        // fresh GET decide what is actionable now — never auto-retry.
        toast.error(t("principles.detail.ownerDecision.actionFailed", {
          defaultValue: "操作被拒绝：{{detail}} 可用操作已刷新，请基于最新状态重新决定。",
          detail: failureDetail === '' ? t("principles.detail.unknownFailure", { defaultValue: "请检查服务日志。" }) : failureDetail,
        }));
      }
    } catch (err) {
      if (epoch !== detailEpoch.current) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (epoch === detailEpoch.current) {
        setActionLoading(false);
        setPendingAction(null);
        setRejectReason("");
        setNewArtifactId("");
        setApproveNote("");
        // Invalidate the stale action list and re-derive from a fresh GET.
        await loadData();
      }
    }
  };

  // ── Render ──────────────────────────────────────────────────────────────
  if (loading || (error === null && principle !== null && principle.id !== id)) {
    return (
      <PageShell>
        <PageLoading cardCount={1} label={t("principles.loading", { defaultValue: "Loading…" })} />
      </PageShell>
    );
  }

  if (error || !principle) {
    return (
      <PageShell>
        <Button variant="ghost" onClick={() => navigate(returnTo)} className="mb-4">
          {t("principles.detail.backToList")}
        </Button>
        <div className="border border-danger/30 rounded-[var(--radius-md)] p-4">
          <p className="text-danger text-sm">{error ?? t("principles.notFound")}</p>
          <Button variant="outline" size="sm" onClick={loadData} className="mt-2">
            {t("principles.retry", { defaultValue: "Retry" })}
          </Button>
        </div>
      </PageShell>
    );
  }

  // Keep each print stable when a principle is reopened or the catalog is sorted.
  const printIndex = Array.from(principle.id).reduce(
    (hash, character) => (hash * 31 + character.charCodeAt(0)) % 4,
    0,
  );
  const hasRules = principle.rules.length > 0;
  const receiptPresentation = receipts?.status === 'ok'
    ? getReceiptPresentation(receipts.effectCount, receipts.presenceCount)
    : null;
  // 切片1（R2/R3/R7）：标题/正文分层——h1 只承载短标题预览；known 路径的逐字
  // 全文在下方 learned 块渲染（一次），unknown 路径在此处正文块渲染（一次）。
  const learnedText = ownerDecision?.learnedPrinciple.status === 'known'
    ? ownerDecision.learnedPrinciple.value.text
    : undefined;
  const learnedKnown = learnedText !== undefined;
  const learnedPreview = learnedText === undefined ? undefined : truncateByCodePoints(learnedText, 240);
  const learnedTruncated = learnedPreview !== learnedText;
  const headlineLayout = splitReadingTitleBody(learnedText ?? principle.text);

  const reflectionQuestions = (
    <section className="mt-6 border-t border-line pt-5">
      <SectionTitle>{t("principles.detail.ownerReflection")}</SectionTitle>
      <div className="space-y-3">
        <div className="text-ink-2 text-body leading-relaxed">
          {t("principles.detail.reflectionQ1")}
        </div>
        <div className="text-ink-2 text-body leading-relaxed">
          {t("principles.detail.reflectionQ2")}
        </div>
        <div className="text-ink-2 text-body leading-relaxed">
          {t("principles.detail.reflectionQ3")}
        </div>
      </div>
    </section>
  );

  return (
    <PageShell key={principle.id} className="principle-reading-sheet">
      <div>
      {/* Back link */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" onClick={() => navigate(returnTo)} className="-ml-2">
          {t("principles.detail.backToList")}
        </Button>
        {principle.status === 'active' && (
          <Button
            type="button"
            variant={pinnedIds.has(principle.id) ? "default" : "outline"}
            size="sm"
            aria-pressed={pinnedIds.has(principle.id)}
            aria-label={t("principles.alwaysOnPinToggleAria", { title: headlineLayout.title })}
            disabled={pinBusy}
            data-testid="principle-detail-always-on-toggle"
            onClick={() => { void handleToggleAlwaysOn(); }}
          >
            {pinnedIds.has(principle.id)
              ? t("principles.alwaysOnPin")
              : t("principles.alwaysOnUnpin")}
          </Button>
        )}
        {/* SPEC-PD-EXAMINER-001 §8.1: verification entry FROM the principle.
            The Examiner page reads the ?principle= prefill (offline-stub only).
            Phase A1: available in production builds, but only for the status
            the evaluation API actually accepts (active). Other statuses get a
            reason instead of an entry that would be refused server-side. */}
        {principle.status === 'active' ? (
          <Link
            to={`/examiner?principle=${encodeURIComponent(String(id ?? ''))}`}
            className="text-body text-ink-3 underline decoration-dotted underline-offset-4 hover:text-ink"
            data-testid="principle-detail-examiner-link"
          >
            {t("principles.detail.examinerEntry", { defaultValue: "Evaluate this principle's behavioral effect" })}
          </Link>
        ) : (
          <span
            className="text-body text-ink-3"
            data-testid="principle-detail-examiner-blocked"
          >
            {t("principles.detail.examinerEntryBlocked", {
              defaultValue: "Only active principles can be evaluated (current status: {{status}}).",
              status: principle.status,
            })}
          </span>
        )}
      </div>

      {pinnedIds.size > pinSoftLimit && (
        <div
          role="status"
          data-testid="principle-detail-always-on-soft-limit-banner"
          className="mb-4 rounded-[var(--radius-md)] border border-amber/40 bg-amber/10 p-3 text-sm text-ink"
        >
          {t("principles.alwaysOnSoftLimitBanner", { count: pinnedIds.size, limit: pinSoftLimit })}
        </div>
      )}

      {/* ── Layer 1: Conclusion ─────────────────────────────────────────── */}
      <section className="principle-reading-intro mb-8 border-b border-line pb-6">
        <div
          className="principle-woodcut"
          aria-hidden="true"
          data-testid="principle-woodcut"
          style={{ backgroundImage: `url("/assets/principles-art-${printIndex + 1}.webp")` }}
        />
        <div className="min-w-0">
          <SectionTitle>{t("principles.detail.conclusion")}</SectionTitle>
          <h1
            className="principle-reading-title text-display font-semibold tracking-tight text-ink mb-4 outline-none focus-visible:outline-1 focus-visible:outline-offset-4 focus-visible:outline-gov"
            ref={readerHeading}
            tabIndex={-1}
            data-testid="principle-detail-title"
          >
            {headlineLayout.title}
          </h1>
          {headlineLayout.body !== null && !learnedKnown && (
            <div
              className="mb-3 text-reading leading-relaxed text-ink whitespace-pre-wrap break-words"
              data-testid="principle-detail-body"
            >
              {headlineLayout.body}
            </div>
          )}
          {ownerDecision !== null && ownerDecision.learnedPrinciple.status !== 'known' && (
            <p className="text-amber text-body leading-relaxed mb-3" data-testid="owner-decision-technical-note">
              {t("principles.detail.ownerDecision.technicalOriginalNote", {
                defaultValue: "以上为原始技术建议文本；可读的行为准则暂缺（保留原文以保证可追溯）。",
              })}
            </p>
          )}
          <Button
            variant="ghost"
            size="sm"
            data-testid="principle-feedback"
            onClick={() => {
              const params = new URLSearchParams({ source: "principle_page", principleId: id ?? "" });
              navigate(`/report-problem?${params.toString()}`);
            }}
          >
            {t("reportProblem.entryFeedback")}
          </Button>
        </div>
      </section>

      {/* ── Owner Decision View — the canonical first layer (SPEC §11.3) ── */}
      {ownerDecision !== null && (
        <section className="mb-8" aria-labelledby="owner-decision-title" data-testid="owner-decision-view">
          <div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h2 id="owner-decision-title" className="text-subtitle font-semibold text-ink">
                  {t(DECISION_STATE_LABEL_KEY[ownerDecision.decisionState])}
                </h2>
                <p className="mt-1 text-body leading-relaxed text-ink-2">
                  {localizeNextAction(ownerDecision.nextAction.code, ownerDecision.nextAction.ownerText, t)}
                </p>
              </div>
              {ownerDecision.sourceReadStatus !== 'complete' && (
                <span data-testid="owner-decision-state" className="w-fit text-caption text-amber">
                  {t("principles.detail.ownerDecision.readsPartial")}
                </span>
              )}
            </div>

            {/* 2. 学到了什么 */}
            <div className="mt-4" data-testid="owner-decision-learned">
              <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                {t("principles.detail.ownerDecision.learned", { defaultValue: "Agent 学到的行为准则" })}
              </p>
              {ownerDecision.learnedPrinciple.status === 'known' ? (
                <>
                  {headlineLayout.body !== null && <p className="mt-1 text-ink-2 text-reading leading-relaxed whitespace-pre-wrap break-words">
                    {learnedPreview}
                  </p>}
                  {learnedTruncated && <details className="mt-3 text-sm text-ink-2"><summary className="cursor-pointer text-gov">{t('principles.detail.fullRule')}</summary><p className="mt-3 whitespace-pre-wrap break-words leading-relaxed">{learnedText}</p></details>}
                  <p className="mt-1 text-ink-4 text-[12px]">
                    {t("principles.detail.ownerDecision.sourceTier", {
                      defaultValue: "来源：{{tier}}（未经改写）",
                      tier: t(`principles.detail.ownerDecision.tier.${ownerDecision.learnedPrinciple.value.sourceTier}`, { defaultValue: ownerDecision.learnedPrinciple.value.sourceTier }),
                    })}
                  </p>
                </>
              ) : (
                <p className="mt-1 text-amber text-body leading-relaxed">
                  {ownerDecision.learnedPrinciple.reason.ownerText}
                </p>
              )}
            </div>
            <div className="mt-5">
              <details className="principle-summary-row" data-testid="principle-formation-disclosure">
                <summary className="principle-summary-heading">
                  <span className="principle-summary-label"><Layers size={18} aria-hidden="true" />{t('principles.detail.summaryFormation')}</span>
                  <span className="principle-summary-text">{previewNarrative(ownerDecision.incidentSummary)}</span>
                  <ChevronDown className="principle-summary-chevron" size={16} aria-hidden="true" />
                </summary>
                <div className="principle-summary-details">
                  <OwnerNarrativeBlock testId="owner-decision-incident" label={t('principles.detail.ownerDecision.incident')} field={ownerDecision.incidentSummary} />
                  <OwnerNarrativeBlock testId="owner-decision-rationale" label={t('principles.detail.ownerDecision.rationale')} field={ownerDecision.rationale} />
                </div>
              </details>
              <details className="principle-summary-row" data-testid="principle-behavior-disclosure">
                <summary className="principle-summary-heading">
                  <span className="principle-summary-label"><Target size={18} aria-hidden="true" />{t('principles.detail.summaryBehavior')}</span>
                  <span className="principle-summary-text">{previewNarrative(ownerDecision.expectedBehavior)}</span>
                  <ChevronDown className="principle-summary-chevron" size={16} aria-hidden="true" />
                </summary>
                <div className="principle-summary-details">
                  {/* 4. 什么时候适用 */}
                  <div>
                    <OwnerNarrativeBlock
                      testId="owner-decision-applicability"
                      label={t("principles.detail.ownerDecision.applicability", { defaultValue: "什么时候适用" })}
                      field={ownerDecision.applicability}
                    />
                    <OwnerNarrativeBlock
                      testId="owner-decision-exceptions"
                      label={t("principles.detail.ownerDecision.exceptions")}
                      field={ownerDecision.nonApplicabilityOrUnknown}
                    />
                  </div>
                  {/* 5. 会怎样改变行为 */}
                  <OwnerNarrativeBlock
                    testId="owner-decision-expected"
                    label={t("principles.detail.ownerDecision.expected", { defaultValue: "批准后会怎样（拟议行为，未部署）" })}
                    field={ownerDecision.expectedBehavior}
                  />
                </div>
              </details>
              <div className="principle-summary-row">
                <div className="principle-summary-heading">
                  <span className="principle-summary-label"><Activity size={18} aria-hidden="true" />{t('principles.detail.ownerDecision.enforcementLabel')}</span>
                  {/* 5b. 当前实际执行 */}
                  {ownerDecision.currentEnforcement.status === 'known' && (
                    <div className="min-w-0" data-testid="owner-decision-enforcement">
                      <p className="mt-1 text-ink-2 text-[14px] leading-relaxed">
                        {ownerDecision.currentEnforcement.value?.state === 'active'
                          ? t("principles.detail.ownerDecision.enforcement.active", { defaultValue: "当前有正在执行的生效方式（见下方明细）。" })
                          : ownerDecision.currentEnforcement.value?.state === 'deactivated'
                            ? t("principles.detail.ownerDecision.enforcement.deactivated", { defaultValue: "此前的执行方式已停用；当前没有正在执行的生效方式。" })
                            : ownerDecision.currentEnforcement.value?.state === 'partially_active'
                              ? t("principles.detail.ownerDecision.enforcement.partial", { defaultValue: "部分执行方式仍在运行（见下方明细）。" })
                              : t("principles.detail.ownerDecision.enforcement.none", { defaultValue: "这条原则当前没有生效中的执行方式。" })}
                      </p>
                      {ownerDecision.currentEnforcement.value?.items.map((item) => (
                        <p key={item.activationRef.id} className="mt-1 text-ink-3 text-[12px]">
                          {item.mode.status === 'known' ? item.mode.value : item.channel}
                          {" · "}
                          {item.active
                            ? t("principles.detail.ownerDecision.enforcement.since", { defaultValue: "生效中（自 {{since}}）", since: item.since.status === 'known' ? item.since.value.slice(0, 10) : '?' })
                            : t("principles.detail.ownerDecision.enforcement.stopped", { defaultValue: "已停用" })}
                        </p>
                      ))}
                    </div>
                  )}
                  {ownerDecision.currentEnforcement.status === 'unknown' && (
                    <p className="text-amber text-body" data-testid="owner-decision-enforcement-unknown">
                      {ownerDecision.currentEnforcement.reason?.ownerText}
                    </p>
                  )}
                </div>
              </div>
            </div>
            <details className="mt-4" data-testid="principle-decision-context">
              <summary className="cursor-pointer py-2 text-body text-gov">{t('principles.detail.summaryContext')}</summary>
              {/* 5c. 证据概览（§12 五维度独立） */}
              {ownerDecision.evidenceSummary.status === 'known' && (
                <div className="mt-4" data-testid="owner-decision-evidence">
                  <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                    {t("principles.detail.ownerDecision.evidence", { defaultValue: "行为证据" })}
                  </p>
                  <p className="mt-1 text-ink-2 text-body leading-relaxed">
                    {ownerDecision.evidenceSummary.value?.ownerExplanation}
                  </p>
                </div>
              )}
              {/* 6. 风险与不确定性 */}
              <div className="mt-4" data-testid="owner-decision-uncertainty">
                <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                  {t("principles.detail.ownerDecision.uncertainty", { defaultValue: "风险与不确定性" })}
                </p>
                {ownerDecision.risk.status === 'known' && (ownerDecision.risk.value?.items.length ?? 0) > 0 && (
                  <ul className="mt-1 space-y-1 text-body text-ink-2">
                    {ownerDecision.risk.value?.items.map((item, index) => (
                      <li key={`risk-${index}`}>{item.text}</li>
                    ))}
                  </ul>
                )}
                {ownerDecision.risk.status === 'known' && (ownerDecision.risk.value?.items.length ?? 0) === 0 && (
                  <p className="mt-1 text-ink-3 text-body">
                    {t("principles.detail.ownerDecision.riskNotAssessed", { defaultValue: "尚未做过风险评估；这不代表没有风险。" })}
                  </p>
                )}
                {ownerDecision.risk.status === 'unknown' && (
                  <p className="mt-1 text-ink-3 text-body">{ownerDecision.risk.reason?.ownerText}</p>
                )}
                {ownerDecision.uncertainty.status === 'known' && ownerDecision.uncertainty.value.length > 0 && (
                  <ul className="mt-2 space-y-1 text-[12px] text-ink-3">
                    {ownerDecision.uncertainty.value.map((item, index) => (
                      <li key={`unc-${index}`}>{item.text}</li>
                    ))}
                  </ul>
                )}
              </div>
              {/* 7. 如何撤销 */}
              <div className="mt-4" data-testid="owner-decision-rollback">
                <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                  {t("principles.detail.ownerDecision.rollback", { defaultValue: "如何停止影响" })}
                </p>
                {ownerDecision.rollback.status === 'known' && (
                  <>
                    <p className="mt-1 text-ink-2 text-body leading-relaxed">{ownerDecision.rollback.value?.ownerText}</p>
                    {ownerDecision.rollback.value?.stopFuture.status === 'known' && (
                      <ul className="mt-1 space-y-1 text-[12px] text-ink-3">
                        {ownerDecision.rollback.value.stopFuture.value.map((item, index) => (
                          <li key={`rb-${index}`}>{item.text}</li>
                        ))}
                      </ul>
                    )}
                    {ownerDecision.rollback.value?.stopFuture.status === 'not_applicable' && (
                      <p className="mt-1 text-ink-3 text-[12px]">{ownerDecision.rollback.value.stopFuture.reason.ownerText}</p>
                    )}
                  </>
                )}
                {ownerDecision.rollback.status === 'unknown' && (
                  <p className="mt-1 text-amber text-body">{ownerDecision.rollback.reason?.ownerText}</p>
                )}
              </div>


              {reflectionQuestions}

            </details>

            {/* 8. Owner Decision — backend-assessed actions only */}
              {/* S3 finding (AI User QA): decided subjects were invisible on the
                  Detail page — the Owner could not see WHEN/HOW this principle
                  was approved. Render completed decisions as history. */}
              {ownerDecision.decisionSubjects.some((subject) => subject.state !== 'pending') && (
              <div className="mt-6" data-testid="owner-decision-history">
                  <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                    {t("principles.detail.ownerDecision.history", { defaultValue: "决定历史" })}
                  </p>
                  <ol className="mt-2 space-y-2 border-l border-line pl-4 text-body text-ink-2">
                    {ownerDecision.decisionSubjects.filter((subject) => subject.state !== 'pending').map((subject) => {
                      const decidedAt = subject.targetRefs.find((target) => target.kind === 'approval')?.recordedAt;
                      const stateKey = `principles.detail.ownerDecision.historyState.${subject.state}`;
                      return (
                        <li key={`hist-${subject.key}`}>
                          {t(stateKey, { defaultValue: subject.state })}
                          {decidedAt !== undefined && <> · <time dateTime={decidedAt}>{formatDate(decidedAt, i18n.language)}</time></>}
                          {' · '}{t(`principles.detail.ownerDecision.channel.${subject.channel}`, { defaultValue: subject.channel })}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
              <div className="mt-5 border-t border-line pt-4" data-testid="owner-decision-actions">
              <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                {t("principles.detail.ownerDecision.decision", { defaultValue: "您的决定" })}
              </p>
              {ownerDecision.availableActions.length === 0 && (
                <p className="mt-1 text-ink-3 text-body">
                  {t("principles.detail.ownerDecision.noActions", { defaultValue: "当前没有可以执行的操作。" })}
                </p>
              )}
              {approvalGroupUnavailable && ownerDecision.availableActions.length > 0 && (
                <div role="alert" className="mt-2 text-body leading-relaxed text-amber" data-testid="detail-approvals-unavailable">
                  <p>{t('focus.workbench.approvalsUnavailable')}</p>
                  <button type="button" onClick={() => { void loadData(); }} className="mt-1 text-gov underline">{t('focus.workbench.retry')}</button>
                </div>
              )}
              {approvalGroup?.records.filter(record => record.status === 'pending').map(record => {
                const allowedActions = ownerDecision.availableActions
                  .filter(action => actionTargetId(action, 'approval') === record.id)
                  .map(action => action.semantic)
                  .filter((semantic): semantic is 'approve' | 'reject' | 'edit_approval' => semantic === 'approve' || semantic === 'reject' || semantic === 'edit_approval');
                // A sibling's broken revision review must not block this record;
                // without any per-record defect the group flag still covers the
                // "multiple versions pending" ambiguity.
                const revisionReviewUnavailable = record.revisionReviewUnavailable
                  ?? (approvalGroup.records.some(entry => entry.status === 'pending' && entry.revisionReviewUnavailable === true)
                    ? false : approvalGroup.revisionReviewUnavailable);
                return <details key={record.id} className="mt-4 rounded border border-line p-4" data-testid="detail-approval-review">
                  <summary className="cursor-pointer text-sm text-gov">{t('focus.workbench.proposal')} · {t(`principles.detail.ownerDecision.channel.${record.channel}`, { defaultValue: record.channel })}</summary>
                  <div className="mt-5"><ApprovalSubjectReading principleId={principle.id} approvalId={record.id} artifactId={record.artifactId} channel={record.channel}
                    showPrincipleLink={false}
                    revisionReview={new Set(approvalGroup.records.filter(entry => entry.status === 'pending').map(entry => entry.artifactId)).size === 1 ? approvalGroup.revisionReview : undefined}
                    revisionReviewUnavailable={revisionReviewUnavailable}
                    allowedActions={allowedActions}
                    lockedReason={ownerDecision.availableActions.some(action => actionTargetId(action, 'approval') === record.id) ? undefined : t('focus.workbench.permissionsUnknown')}
                    onResolved={message => { toast.success(message); refreshCatalog?.(); void loadData(); }} /></div>
                </details>;
              })}
              <div className="mt-2 flex flex-wrap gap-3">
                {ownerDecision.availableActions.filter(action => action.semantic === 'disable').map((action) => (
                  <Button
                    key={action.key}
                    variant={action.semantic === 'reject' ? 'destructive' : action.semantic === 'disable' ? 'outline' : 'default'}
                    size="sm"
                    disabled={actionLoading}
                    data-action-semantic={action.semantic}
                    onClick={() => {
                      setRejectReason("");
                      setApproveNote("");
                      setPendingAction(action);
                    }}
                  >
                    {localizeActionLabel(action, t)}
                  </Button>
                ))}
              </div>
              {ownerDecision.blockers.length > 0 && (
                <ul className="mt-3 space-y-1 text-[12px] text-ink-3">
                  {ownerDecision.blockers.map((blocker, index) => (
                    <li key={`blk-${index}`} data-testid="owner-decision-blocker">
                      {localizeAggregatedBlocker(blocker.reason, t)}
                    </li>
                  ))}
                </ul>
              )}
              {/* ── Action confirmation (SPEC §8.4) ───────────────────────────
                  Rendered inside the decision region, not at the page root: a
                  click that only changes visibility must land where the Owner
                  is looking (PRI-947). */}
              {pendingAction !== null && (
                <div className="border-t border-line pt-6 mt-6" data-testid="owner-decision-confirm">
                  <SectionTitle>{pendingAction.label}</SectionTitle>
                  <div className="mt-2 p-3 bg-gov/5 border border-gov/20 rounded-[var(--radius-md)]">
                    {pendingAction.expectedConsequence.status === 'known' && (
                      <div className="mb-3">
                        {pendingAction.expectedConsequence.value.map((item, index) => (
                          <p key={`exp-${index}`} className="text-ink-2 text-body leading-relaxed mb-1">{item.text}</p>
                        ))}
                      </div>
                    )}
                    <p className="text-ink-2 text-body mb-3">{pendingAction.confirmation.text}</p>
                    {pendingAction.requirements.some((req) => req.name === 'newArtifactId') && (
                      <>
                        <label className="block font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3 mb-2">
                          {t("principles.detail.editNewArtifactLabel", { defaultValue: "新的已验证工件 ID" })}
                        </label>
                        <input
                          type="text"
                          value={newArtifactId}
                          onChange={(e) => setNewArtifactId(e.target.value)}
                          placeholder={t("principles.detail.editNewArtifactPlaceholder", { defaultValue: "输入新的已验证工件 ID" })}
                          className="w-full border border-line rounded-[var(--radius-md)] bg-surface text-ink px-3 py-2 text-body mb-2 font-mono focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gov"
                          aria-label={t("principles.detail.editNewArtifactPlaceholder", { defaultValue: "输入新的已验证工件 ID" })}
                        />
                      </>
                    )}
                    {pendingAction.requirements.some((req) => req.name === 'reason') && (
                      <>
                        <label className="block font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3 mb-2">
                          {t("principles.detail.rejectReasonLabel", { defaultValue: "拒绝原因" })}
                        </label>
                        <textarea
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                          placeholder={t("principles.detail.rejectReasonPlaceholder")}
                          className="w-full border border-line rounded-[var(--radius-md)] bg-surface text-ink px-3 py-2 text-body min-h-[80px] resize-y focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gov"
                          aria-label={t("principles.detail.rejectReasonPlaceholder")}
                        />
                      </>
                    )}
                    {pendingAction.requirements.some((req) => req.name === 'note') && (
                      <>
                        <label className="block font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3 mb-2">
                          {t("principles.detail.approveNoteLabel", { defaultValue: "批准备注（可选）" })}
                        </label>
                        <textarea
                          data-testid="owner-decision-note"
                          value={approveNote}
                          onChange={(e) => setApproveNote(e.target.value)}
                          placeholder={pendingAction.requirements.find((req) => req.name === 'note')?.ownerText
                            ?? t("principles.detail.approveNotePlaceholder", { defaultValue: "写下批准的理由（可留空）" })}
                          className="w-full border border-line rounded-[var(--radius-md)] bg-surface text-ink px-3 py-2 text-body min-h-[80px] resize-y focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gov"
                          aria-label={t("principles.detail.approveNoteLabel", { defaultValue: "批准备注（可选）" })}
                        />
                      </>
                    )}
                    <div className="flex gap-2 mt-3">
                      <Button
                        variant={pendingAction.semantic === 'reject' ? 'destructive' : 'default'}
                        size="sm"
                        disabled={actionLoading
                          || (pendingAction.requirements.some((req) => req.name === 'reason') && !rejectReason.trim())
                          || (pendingAction.requirements.some((req) => req.name === 'newArtifactId') && !newArtifactId.trim())}
                        onClick={() => {
                          const action = pendingAction;
                          void submitOwnerAction(action);
                        }}
                      >
                        {t("principles.detail.confirm", { defaultValue: "确认" })}
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => { setPendingAction(null); setRejectReason(""); setNewArtifactId(""); setApproveNote(""); }}>
                        {t("principles.detail.cancel")}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>

          </div>
        </section>
      )}
      {ownerDecision === null && ownerDecisionUnavailable !== null && (
        <section className="mb-8" data-testid="owner-decision-unavailable">
          <div className="rounded-[var(--radius-md)] border border-amber/30 bg-amber/5 p-4" role="status">
            <p className="text-ink-2 text-body">
              {t("principles.detail.ownerDecision.unavailable", { defaultValue: "决策视图暂时不可用，无法据此做决定。" })}
            </p>
            <p className="mt-1 text-ink-4 text-[12px] font-mono">{ownerDecisionUnavailable.reason}</p>
          </div>
        </section>
      )}

      {(governance !== null || governanceUnavailable !== null || receipts !== null || evidenceAudit !== null) && (
      <details className="mb-8 border-t border-line pt-4" data-testid="principle-review-records">
        <summary className="cursor-pointer py-2 text-body text-gov">{t('principles.detail.summaryRecords')}</summary>
      {(governance !== null || governanceUnavailable !== null) && (
        <section className="mb-8" aria-labelledby="governance-summary-title">
          <SectionTitle>{t('principles.detail.governance.title')}</SectionTitle>
          {governance !== null ? (
            <div
              data-testid="governance-summary"
              className={`rounded-[var(--radius-md)] border p-4 ${governance.dataQuality.degraded ? 'border-amber/30 bg-amber/5' : 'border-gov/25 bg-gov/5'}`}
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <h2 id="governance-summary-title" className="text-subtitle font-semibold text-ink">
                    {t(`principles.detail.${governance.summary.headlineCode}`, { defaultValue: governance.summary.headlineCode })}
                  </h2>
                  <p className="mt-1 text-body leading-relaxed text-ink-2">
                    {t(`principles.detail.${governance.summary.reasonCode}`, { defaultValue: governance.summary.reasonCode })}
                  </p>
                </div>
                <span className="w-fit rounded-full border border-line px-2 py-1 font-mono text-caption text-ink-3">
                  {t(`principles.detail.governance.confidence.${governance.dataQuality.degraded ? 'degraded' : 'strong'}`)}
                </span>
              </div>

              <dl className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div><dt className="font-mono text-caption text-ink-4">{t('principles.detail.governance.principleState')}</dt><dd className="text-body text-ink-2">{t(`principles.detail.governance.state.${governance.principleState.value}`)}</dd></div>
                <div><dt className="font-mono text-caption text-ink-4">{t('principles.detail.governance.process')}</dt><dd className="text-body text-ink-2">{governance.process.stage === undefined ? t('principles.detail.governance.none') : t(`principles.detail.governance.stage.${governance.process.stage}`)}</dd></div>
                <div><dt className="font-mono text-caption text-ink-4">{t('principles.detail.governance.automation')}</dt><dd className="text-body text-ink-2">{t(`principles.detail.governance.automationState.${governance.automation.state}`)}</dd></div>
              </dl>

              <div data-testid="governance-next-action" className="mt-4 border-l-2 border-l-gov pl-3">
                <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">{t('principles.detail.governance.nextAction')}</p>
                <p className="text-body text-ink-2">{t(`principles.detail.${governance.summary.nextActionCode}`, { defaultValue: governance.summary.nextActionCode })}</p>
              </div>

              {governance.attention.items.length > 0 && (
                <div className="mt-4">
                  <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">{t('principles.detail.governance.blockers')}</p>
                  <ul className="mt-1 space-y-1 text-body text-ink-2">
                    {groupByReasonCode(governance.attention.items).map(group => <li key={group.reasonCode}>{formatGroupedReasonLine(t, 'principles.detail.governance.attention', group)}</li>)}
                  </ul>
                </div>
              )}

              {governance.dataQuality.degraded && (
                <div data-testid="governance-data-quality" className="mt-4 rounded-[var(--radius-sm)] border border-amber/20 p-3">
                  <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-amber">{t('principles.detail.governance.uncertainty')}</p>
                  <ul className="mt-1 space-y-1 text-[12px] text-ink-3">
                    {groupByReasonCode(governance.dataQuality.issues).map(group => <li key={group.reasonCode}>{formatGroupedReasonLine(t, 'principles.detail.governance.issue', group)}</li>)}
                  </ul>
                </div>
              )}

            </div>
          ) : (
            <div data-testid="governance-data-quality" className="rounded-[var(--radius-md)] border border-amber/30 bg-amber/5 p-4" role="status">
              <h2 id="governance-summary-title" className="text-subtitle font-semibold text-ink">{t('principles.detail.governance.unavailable')}</h2>
              <p className="mt-1 text-body text-ink-2">{t('principles.detail.governance.unavailableReason')}</p>
              <p className="mt-2 text-[12px] text-ink-3">{t('principles.detail.governance.unavailableNextAction')}</p>
            </div>
          )}
        </section>
      )}

      <FollowUp key={principle.id} principleId={principle.id} />

      {/* ── PRI-533: Receipt history (生效履历) ─────────────────────────── */}
      {receipts !== null && (
        <section className="mb-8" aria-labelledby="receipt-history-title">
          <SectionTitle>{t('principles.detail.receipts.title')}</SectionTitle>
          {receipts.status === 'ok' ? (
            <div data-testid="receipt-history" className="rounded-[var(--radius-md)] border border-line p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                {/* PRI-572 + SPEC-PD-UIUX-001 R1: presence ≠ effect, and zero
                    ≠ never-happened. The headline is chosen from BOTH verified
                    counts (getReceiptPresentation) — an unverified "already in
                    context" claim is never derived from approval/activation. */}
                <h2 id="receipt-history-title" className="text-reading font-semibold text-ink">
                  {receiptPresentation?.headlineKey === 'principles.detail.receipts.headline'
                    ? t(receiptPresentation.headlineKey, {
                        defaultValue: '',
                        effectCount: receipts.effectCount,
                        lastEffectAt: receipts.lastEffectAt ? formatDate(receipts.lastEffectAt, i18n.language) : '',
                      })
                    : t(receiptPresentation?.headlineKey ?? 'principles.detail.receipts.headlinePresence')}
                </h2>
                <span data-testid="receipt-history-counts" className="font-mono text-caption text-ink-3">
                  {t('principles.detail.receipts.counts', { effectCount: receipts.effectCount, presenceCount: receipts.presenceCount })}
                </span>
              </div>
              {receiptPresentation?.showZeroEffectExplanation && (
                <p data-testid="receipt-history-zero-effect" className="mt-2 text-[12px] leading-relaxed text-ink-3">
                  {t(receipts.presenceCount > 0
                    ? 'principles.detail.receipts.zeroEffectPresence'
                    : 'principles.detail.receipts.zeroEffectNone')}
                </p>
              )}
              {receiptPresentation?.presenceMissing && (
                <p data-testid="receipt-history-presence-missing" className="mt-2 text-[12px] leading-relaxed text-ink-3">
                  {t('principles.detail.receipts.presenceMissingNote')}
                </p>
              )}
              {receipts.events.length > 0 ? (
                <ul className="mt-3 space-y-1.5">
                  {receipts.events.map((event, index) => (
                    <li key={`${event.createdAt}-${index}`} className={`flex flex-wrap items-baseline gap-2 text-body ${event.level === 'presence' ? 'text-ink-4' : 'text-ink-2'}`}>
                      <span className="font-mono text-caption text-ink-4">{event.createdAt.slice(0, 16).replace('T', ' ')}</span>
                      <span className="font-mono text-caption">{t(`principles.detail.receipts.kind.${event.kind}`, { defaultValue: event.kind })}</span>
                      {event.digest && <span className="min-w-0 flex-1 truncate" title={event.digest}>{event.digest}</span>}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-body text-ink-3">{t('principles.detail.receipts.empty')}</p>
              )}
              <p className="mt-3 text-caption leading-relaxed text-ink-4">{t('principles.detail.receipts.note')}</p>
              {/* PRI-590: evidence coverage disclosure — observed evidence, not full history */}
              <div className="mt-3 border-t border-line pt-3">
                <ReceiptCoverageDisclosure coverage={receipts.coverage} />
              </div>
            </div>
          ) : (
            <div data-testid="receipt-history-degraded" className="rounded-[var(--radius-md)] border border-amber/30 bg-amber/5 p-4" role="status">
              {/* PRI-590: localized zero-state headline (disabled vs unavailable), then the technical reason.
                  i18n.t (common ns) because the label key is a full path shared with the Activation page. */}
              <h3 className="text-body font-semibold text-ink">{i18n.t(getReceiptSourceStatusLabelKey(receipts.coverage.sourceStatus))}</h3>
              <p className="mt-1 text-body text-ink-2">{receipts.reason ?? t('principles.detail.receipts.unavailableReason')}</p>
              {receipts.nextAction && <p className="mt-1 text-[12px] text-ink-3">{receipts.nextAction}</p>}
            </div>
          )}
        </section>
      )}

      {/* ── PD v2 Phase 1: Intervention Evidence Audit (证据链四问) ─────── */}
      {evidenceAudit !== null && (
        <section className="mb-8" aria-labelledby="evidence-audit-title">
          <SectionTitle>{t('principles.detail.evidenceAudit.title')}</SectionTitle>
          {evidenceAudit.status === 'ok' ? (
            <div data-testid="evidence-audit" className="rounded-[var(--radius-md)] border border-line p-4">
              <h2 id="evidence-audit-title" className="text-reading font-semibold text-ink">
                {t('principles.detail.evidenceAudit.headline', {
                  d: evidenceAudit.deliveries.length,
                  a: evidenceAudit.applications.length,
                  e: evidenceAudit.episodes.length,
                  f: evidenceAudit.effects.length,
                  o: evidenceAudit.outcomes.length,
                })}
              </h2>
              {evidenceAudit.unresolvedReferences.length > 0 && (
                <p data-testid="evidence-audit-unresolved" className="mt-2 text-[12px] text-amber">
                  {t('principles.detail.evidenceAudit.unresolved', {
                    count: evidenceAudit.unresolvedReferences.length,
                  })}
                </p>
              )}
              <dl className="mt-3 space-y-2 text-body">
                {([
                  ['delivery', 'principles.detail.evidenceAudit.sectionDelivery', evidenceAudit.deliveries, 'delivery'],
                  ['application', 'principles.detail.evidenceAudit.sectionApplication', evidenceAudit.applications, 'application'],
                  ['episode', 'principles.detail.evidenceAudit.sectionEpisode', evidenceAudit.episodes, 'behavior_episode'],
                  ['effect', 'principles.detail.evidenceAudit.sectionEffect', evidenceAudit.effects, 'effect'],
                  ['outcome', 'principles.detail.evidenceAudit.sectionOutcome', evidenceAudit.outcomes, 'outcome'],
                ] as const).map(([key, labelKey, list, recordKind]) => (
                  <div key={key} className="border-t border-line pt-2">
                    <dt className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">{t(labelKey)}</dt>
                    <dd className="mt-1">
                      {list.length === 0 ? (
                        <span className="text-body text-ink-3">
                          {t('principles.detail.evidenceAudit.emptySection')}
                        </span>
                      ) : (
                        <ul className="space-y-1">
                          {list.map((record) => (
                            <li key={record.evidenceId} className="flex flex-wrap items-baseline gap-2 text-body text-ink-2">
                              <span className="font-mono text-caption text-ink-4">{record.recordedAt.slice(0, 16).replace('T', ' ')}</span>
                              <span className="font-mono text-caption">{record.summary}</span>
                              <span className="min-w-0 flex-1 break-words" title={`${record.observationKey}\n${record.detail}`}>{record.detail}</span>
                              {record.associationStatus === 'pending_association' && (
                                <span className="font-mono text-caption rounded bg-amber/15 px-1.5 py-0.5 text-amber">
                                  {t('principles.detail.evidenceAudit.pending')}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </dd>
                    {evidenceAudit.pages[recordKind].hasMore && (
                      <Button variant="ghost" size="sm" disabled={loadingEvidenceKind !== null} onClick={() => void loadOlderEvidence(recordKind)}>
                        {loadingEvidenceKind === recordKind ? t('principles.detail.evidenceAudit.loading') : t('principles.detail.evidenceAudit.loadOlder')}
                      </Button>
                    )}
                  </div>
                ))}
              </dl>
              {evidenceAudit.capabilityDeclarations.length > 0 && (
                <details className="mt-3 border-t border-line pt-3">
                  <summary className="cursor-pointer font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                    {t('principles.detail.evidenceAudit.capabilities')}
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {evidenceAudit.capabilityDeclarations.map((cap) => (
                      <li key={`${cap.hostKind}-${cap.capability}`} className="text-[12px] text-ink-3">
                        <span className="font-mono">{cap.hostKind} · {cap.capability} · {cap.status}</span>
                        {cap.note && <span> — {cap.note}</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {/* SPEC-PD-UIUX-001 R6: engineering details (revision references,
                  payload digests, source identifiers, phase labels) are kept
                  verbatim for traceability but moved out of the default Owner
                  view — the default view shows the records and the gaps. */}
              <details className="mt-3 border-t border-line pt-3" data-testid="evidence-audit-technical">
                <summary className="cursor-pointer font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                  {t('principles.detail.evidenceAudit.technicalSummary')}
                </summary>
                <p className="mt-2 text-caption leading-relaxed text-ink-4">
                  {t('principles.detail.evidenceAudit.technicalNote')}
                </p>
                <ul className="mt-2 space-y-1">
                  {([
                    ['principles.detail.evidenceAudit.sectionDelivery', evidenceAudit.deliveries],
                    ['principles.detail.evidenceAudit.sectionApplication', evidenceAudit.applications],
                    ['principles.detail.evidenceAudit.sectionEpisode', evidenceAudit.episodes],
                    ['principles.detail.evidenceAudit.sectionEffect', evidenceAudit.effects],
                    ['principles.detail.evidenceAudit.sectionOutcome', evidenceAudit.outcomes],
                  ] as const).flatMap(([labelKey, list]) =>
                    list.map((record) => (
                      <li key={record.evidenceId} className="text-caption leading-relaxed text-ink-4">
                        <span className="font-mono">{record.evidenceId}</span>
                        {record.sourceStatus === 'unknown' && <> · {t('principles.detail.evidenceAudit.sourceUnknown')}</>}
                        {record.contentRedactedAt && <> · {t('principles.detail.evidenceAudit.contentRedacted', { date: record.contentRedactedAt.slice(0, 10) })}</>}
                        {record.contentReference && (
                          <> · {t('principles.detail.evidenceAudit.contentReference', {
                            resolution: record.contentReference.resolution === 'resolved' ? t('principles.detail.evidenceAudit.referenceResolved') : t('principles.detail.evidenceAudit.referenceUnresolved'),
                            principleId: record.contentReference.principleId,
                            artifactId: record.contentReference.artifactId ? ` · ${record.contentReference.artifactId}` : '',
                            // Review round (P2): keep the payload digest traceable —
                            // the technical note promises it.
                            payloadDigest: ` · ${t('principles.detail.evidenceAudit.payloadDigestLabel')}: ${record.contentReference.payloadDigest ?? t('principles.detail.evidenceAudit.noPayloadDigest')}`,
                          })}</>
                        )}
                        {record.activationReference && (
                          <> · {t('principles.detail.evidenceAudit.activationReference', {
                            activationId: record.activationReference.activationId,
                            activatedAt: record.activationReference.activatedAt ? ` · ${record.activationReference.activatedAt}` : '',
                            snapshotDigest: ` · ${t('principles.detail.evidenceAudit.snapshotDigestLabel')}: ${record.activationReference.sourceSnapshotDigest}`,
                          })}</>
                        )}
                        {record.nativeLineage.length > 0 && <> · {t('principles.detail.evidenceAudit.nativeLineage', { lineage: record.nativeLineage.join(' · ') })}</>}
                      </li>
                    ))
                  )}
                </ul>
              </details>
              <p className="mt-3 text-caption leading-relaxed text-ink-4">
                {t('principles.detail.evidenceAudit.note')}
              </p>
            </div>
          ) : (
            <div data-testid="evidence-audit-degraded" className="rounded-[var(--radius-md)] border border-amber/30 bg-amber/5 p-4" role="status">
              <h3 className="text-body font-semibold text-ink">
                {t('principles.detail.evidenceAudit.unavailable')}
              </h3>
              <p className="mt-1 text-body text-ink-2">{evidenceAudit.reason ?? '—'}</p>
              {evidenceAudit.nextAction && <p className="mt-1 text-[12px] text-ink-3">{evidenceAudit.nextAction}</p>}
            </div>
          )}
        </section>
      )}

      </details>
      )}
      {ownerDecision === null && reflectionQuestions}
      <details className="mb-8 border-t border-line pt-4" data-testid="principle-extra-context"><summary className="cursor-pointer text-sm text-gov">{t('principles.detail.extraContext')}</summary><div className="mt-5">
      {/* ── Layer 2: Why (technical proposal fields — original texts) ────── */}
      <section className="mb-8">
        <SectionTitle>{t("principles.detail.whyExists")}</SectionTitle>

        <div className="space-y-3 mb-6">
          <div>
            <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3">
              {t("principles.detail.applicable", { defaultValue: "适用场景（原始触发配置）" })}
            </span>
            <p className="text-ink-2 text-[14px] leading-relaxed font-mono break-all">
              {principle.triggerPattern || t("principles.detail.notSpecified", { defaultValue: "未指定" })}
            </p>
          </div>
          <div>
            <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3">
              {t("principles.detail.expectedBehavior", { defaultValue: "预期行为（原始建议）" })}
            </span>
            <p className="text-ink-2 text-[14px] leading-relaxed">
              {principle.action || t("principles.detail.notSpecified", { defaultValue: "未指定" })}
            </p>
          </div>
        </div>

        {/* Evidence list — Wave 6: stop showing raw UUIDs as primary content.
            Same pattern as PainPage Layer 3: count line + copy-debug-id button
            is the primary action; raw IDs only appear in a collapsed tech-details
            panel for developer troubleshooting. The Owner never reads UUIDs in
            the main review flow. */}
        {principle.derivedFromPainIds.length > 0 && (
          <div>
            <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3">
              {t("principles.detail.evidence")}
            </span>
            <div className="mt-2 flex items-center gap-3 flex-wrap">
              <p className="text-ink-2 text-[14px] leading-relaxed">
                {t("principles.detail.evidenceCount", {
                  defaultValue: "已关联 {{count}} 条证据记录",
                  count: principle.derivedFromPainIds.length,
                })}
              </p>
              <Button
                variant="ghost"
                size="sm"
                onClick={async () => {
                  try {
                    const summary = principle.derivedFromPainIds
                      .map((pid, i) => `pain_${i + 1}_id: ${pid}`)
                      .join("\n");
                    await navigator.clipboard.writeText(summary);
                    setEvidenceCopied(true);
                    setTimeout(() => setEvidenceCopied(false), 2000);
                  } catch (error) {
                    // clipboard unavailable — expand as fallback
                    console.warn("Evidence ID copy failed; expanding technical details.", error);
                    if (!evidenceExpanded) setEvidenceExpanded(true);
                  }
                }}
                className="font-mono text-caption h-7"
              >
                {evidenceCopied
                  ? t("principles.detail.evidenceCopied", { defaultValue: "已复制" })
                  : t("principles.detail.copyEvidenceId", { defaultValue: "复制证据 ID" })}
              </Button>
              <button
                type="button"
                onClick={() => setEvidenceExpanded((v) => !v)}
                className="font-mono text-caption text-ink-4 hover:text-ink-3 transition-colors underline-offset-2 hover:underline"
              >
                {t("principles.detail.expandTechDetails", { defaultValue: "展开技术细节" })}
              </button>
              {/* Wave 7: link to evidence chain page so Owner knows where to use the copied ID.
                  PRI-942: that page is /pain — /evidence was never a route. */}
              <Link
                to="/pain"
                className="font-mono text-caption text-gov hover:underline transition-colors"
              >
                {t("principles.detail.viewEvidenceChain", { defaultValue: "在证据链页查看 →" })}
              </Link>
            </div>
            {evidenceExpanded && (
              <div className="mt-3 p-3 bg-paper-2 border border-line rounded-[var(--radius-sm)]">
                <div className="grid grid-cols-[auto 1fr] gap-x-4 gap-y-2 text-body">
                  {principle.derivedFromPainIds.map((painId, idx) => (
                    <div key={`${painId}-${idx}`} className="contents">
                      <span className="font-mono text-ink-4">
                        {t("principles.detail.evidenceIdLabel", {
                          defaultValue: "证据 {{n}} ID",
                          n: idx + 1,
                        })}
                      </span>
                      <span className="font-mono text-ink-2 break-all">{painId}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>


      </div></details>
      {/* ── Layer 3: Full trajectory (collapsed by default, D section) ──── */}
      <details className="mb-8 border border-line rounded-[var(--radius-md)]">
        <summary className="px-4 py-3 cursor-pointer font-mono text-eyebrow uppercase tracking-[0.1em] text-ink-3 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gov">
          {t("principles.detail.trajectory")}
        </summary>
        <div className="px-4 pb-4 border-t border-line pt-4">
          {governance !== null && (
            <section className="mb-6" data-testid="governance-timeline">
              <SectionTitle>{t('principles.detail.governance.timeline')}</SectionTitle>
              {governance.timeline.length === 0 ? <p className="text-body text-ink-4">{t('principles.detail.governance.timelineEmpty')}</p> : (
                <ol className="space-y-3 border-l border-line pl-4">
                  {governance.timeline.map((event, index) => {
                    const derived = event.code === 'revision_requested' || event.code === 'revision_reopened';
                    return <li key={`${event.sourceRef.type}-${event.sourceRef.id}-${event.code}-${index}`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-body text-ink-2">{t(`principles.detail.governance.timelineCode.${event.code}`, { defaultValue: event.code })}</span>
                        <span className="rounded border border-line px-1.5 py-0.5 font-mono text-caption text-ink-4">{t(`principles.detail.governance.${derived ? 'derived' : 'fact'}`)}</span>
                      </div>
                      <p className="mt-0.5 font-mono text-caption text-ink-4">{event.occurredAt ?? event.recordedAt}</p>
                    </li>;
                  })}
                </ol>
              )}
            </section>
          )}
          {/* Trajectory timeline — render from real data if available */}
          {trajectory?.degraded && (
            <div className="mb-4 p-3 bg-amber/5 border border-amber/20 rounded-[var(--radius-sm)]">
              <p className="text-amber text-[12px] font-mono">
                {trajectory.degraded.reason}
              </p>
              <p className="text-ink-4 text-caption mt-1">
                {trajectory.degraded.nextAction}
              </p>
            </div>
          )}

          <div className="space-y-4">
            {(trajectory?.stages ?? []).length > 0 ? (
              trajectory!.stages.map((stage: TrajectoryStageData) => (
                <div key={stage.key} className="flex gap-4">
                  <span className="font-mono text-[12px] text-ink-3 min-w-[80px]">
                    {t(STAGE_LABEL_KEYS[stage.key] ?? `principles.detail.stage${stage.key}`, { defaultValue: stage.key })}
                  </span>
                  <div className="flex-1">
                    {stage.status === 'available' ? (
                      <>
                        <p className="text-ink-2 text-body">{stage.summary}</p>
                        {stage.detail && (
                          <p className="text-ink-3 text-[12px] mt-0.5">{stage.detail}</p>
                        )}
                        {stage.timestamp && (
                          <p className="text-ink-4 text-caption mt-0.5 font-mono">{stage.timestamp}</p>
                        )}
                      </>
                    ) : (
                      <p className="text-ink-4 text-body">
                        {stage.unavailableReason ?? '—'}
                        {stage.nextAction && (
                          <span className="block text-ink-4 text-caption mt-0.5">
                            {stage.nextAction}
                          </span>
                        )}
                      </p>
                    )}
                  </div>
                </div>
              ))
            ) : (
              // Fallback: show loading state or no-data message
              ['evidence', 'diagnosis', 'proposal', 'review', 'deploy', 'behavior'].map((key) => (
                <div key={key} className="flex gap-4">
                  <span className="font-mono text-[12px] text-ink-3 min-w-[80px]">
                    {t(STAGE_LABEL_KEYS[key] ?? `principles.detail.stage${key}`, { defaultValue: key })}
                  </span>
                  <div className="flex-1">
                    <p className="text-ink-4 text-body">
                      {trajectory === null
                        ? t("principles.detail.trajectoryLoadFailed", { defaultValue: "无法加载轨迹数据" })
                        : "—"}
                    </p>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Lifecycle metrics — only when principle has rules (F.1) */}
          {hasRules && lifecycle && (
            <div className="mt-6 pt-4 border-t border-line">
              <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3">
                {t("principles.detail.lifecycleMetrics", { defaultValue: "生命周期指标" })}
              </span>
              {/* F.1 honest label */}
              <p className="text-amber text-[12px] font-mono mt-1 mb-3">
                {t("principles.detail.lifecycleNote")}
              </p>

              {lifecycle.adherence.insufficientData ? (
                <p className="text-ink-3 text-body leading-relaxed">
                  {t("principles.detail.insufficientData")}
                </p>
              ) : (
                <div>
                  <p className="text-ink-2 text-[14px]">
                    {t("principles.detail.adherenceRate", { defaultValue: "遵守率" })}: {lifecycle.adherence.rate !== null ? `${(lifecycle.adherence.rate * 100).toFixed(1)}%` : "—"}
                  </p>
                  <p className="text-ink-3 text-[12px] mt-1">{lifecycle.adherence.note}</p>
                </div>
              )}

              {lifecycle.ruleMetrics.length > 0 && (
                <div className="mt-3">
                  {lifecycle.ruleMetrics.map((rm) => (
                    <div key={rm.ruleId} className="flex gap-3 text-[12px] font-mono text-ink-3">
                      <span>{rm.ruleId}</span>
                      <span>{t("principles.detail.triggered", { defaultValue: "触发" })}: {rm.triggered}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {hasRules && !lifecycle && (
            <div className="mt-6 pt-4 border-t border-line">
              <p className="text-ink-3 text-body">
                {t("principles.detail.lifecycleLoadFailed", { defaultValue: "无法加载生命周期指标。您可以稍后重试。" })}
              </p>
            </div>
          )}
        </div>
      </details>
      </div>
    </PageShell>
  );
}

function previewNarrative(field: OwnerDecisionViewCore['incidentSummary']): string {
  const narrative = narrativeTexts(field);
  const text = narrative.status === 'known' ? narrative.texts[0] : narrative.reason;
  return text ? truncateByCodePoints(text, 96) : '—';
}

/** Small presentational block: known narrative items or the honest unknown. */
function OwnerNarrativeBlock({ label, field, testId }: {
  label: string;
  field: OwnerDecisionViewCore['incidentSummary'];
  testId: string;
}) {
  const rendered = narrativeTexts(field);
  return (
    <div className="mt-4" data-testid={testId}>
      <p className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">{label}</p>
      {rendered.status === 'known' ? (
        rendered.texts.length > 0 ? (
          rendered.texts.map((text, index) => (
            <p key={`${testId}-${index}`} className="mt-1 text-ink-2 text-[14px] leading-relaxed">{text}</p>
          ))
        ) : (
          <p className="mt-1 text-ink-4 text-body">—</p>
        )
      ) : (
        <p className="mt-1 text-ink-3 text-body leading-relaxed">{rendered.reason}</p>
      )}
    </div>
  );
}
