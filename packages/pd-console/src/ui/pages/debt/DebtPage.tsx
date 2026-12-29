import React, { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { FreshnessStamp } from "../../components/layout/freshness-stamp.js";
import { StatePanel } from "../../components/ui/state-panel.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { describeApiError } from "../../utils/technical-detail.js";
import { Button } from "../../components/ui/button.js";
import { AlertTriangle, Archive, Trash2, Check, X, RotateCcw } from "lucide-react";
import {
  fetchPrinciples,
  fetchAllActivations,
  fetchGovernanceQueue,
  archivePrinciple,
  unarchivePrinciple,
  disableActivation,
} from "../../api.js";
import {
  validatePrinciplesList,
  validateActivations,
  validateGovernanceQueue,
} from "../../utils/validators.js";
import type {
  PrincipleListItemData,
  ActivationRecordData,
  StagnationSignalData,
  PrinciplesListData,
  ActivationsData,
  GovernanceQueueData,
} from "../../utils/validators.js";
import type { ItemSource, MergedSource } from "../../utils/console-target.js";
import { useConsoleTargetState, actingAs } from "../../utils/console-target-store.js";
import { readScoped, useReadScopeKey } from "../../utils/scope-read.js";
import { ReadScopeNotice } from "../../components/scope/read-scope-notice.js";
import { SourceChip } from "../../components/scope/source-chip.js";

// ── Debt Item Type ───────────────────────────────────────────────────────────
interface DebtItem {
  /** The principle id inside its workspace — the same id in another workspace is another item. */
  key: string;
  /** `null` on a single-workspace instance; else the workspace the principle is a record of. */
  source: ItemSource | null;
  id: string; // Principle ID
  text: string;
  triggerPattern: string;
  type: "never_activated" | "stagnant";
  daysSince?: number; // Only for stagnant approvals
  approvalId?: string; // Existing pending decision; never create a new one here
  status: string; // 'active' | 'candidate' | 'probation' | etc.
  activeActivationRecords?: ActivationRecordData[]; // List of active activations to disable
}

const refOf = (source: ItemSource | null): string => source?.workspaceRef ?? "";

/**
 * One workspace's own debt, from its own three answers: a principle is judged
 * inside the workspace that holds it (its activations, its stagnation
 * signals), never against another workspace's.
 */
function deriveDebtItems(
  allPrinciples: readonly PrincipleListItemData[],
  allActivations: readonly ActivationRecordData[],
  validatedGovQueue: GovernanceQueueData,
  source: ItemSource | null,
): DebtItem[] {
  const items: DebtItem[] = [];
  const stagnationSignals = validatedGovQueue.stagnationSignals;

  // Pending approvals are decisions, not archiveable debt. Put the oldest
  // decision first for each principle; the existing workbench owns the rest.
  const pendingPrincipleIds = new Set([
    ...(validatedGovQueue.pendingPrincipleIds ?? []),
    ...stagnationSignals.map(signal => signal.principleId),
  ]);
  for (const signal of [...stagnationSignals].sort((a, b) => b.daysSince - a.daysSince)) {
    if (items.some(item => item.id === signal.principleId)) continue;
    const p = allPrinciples.find(principle => principle.id === signal.principleId);
    if (p) {
      items.push({
        key: `${refOf(source)}.${p.id}`,
        source,
        id: p.id,
        text: p.text,
        triggerPattern: p.triggerPattern,
        type: "stagnant",
        daysSince: signal.daysSince,
        status: p.status,
        approvalId: signal.approvalId,
      });
    }
  }

  // Only genuinely unactivated active principles with no pending decision
  // are eligible for the reversible archive action.
  const activePrinciples = allPrinciples.filter(p => p.status === "active" && !pendingPrincipleIds.has(p.id));
  for (const p of activePrinciples) {
    const principleActivations = allActivations.filter(a => a.principleId === p.id);
    const hasActiveActivation = principleActivations.some(a => a.status === "active");
    if (!hasActiveActivation) {
      items.push({
        key: `${refOf(source)}.${p.id}`,
        source,
        id: p.id,
        text: p.text,
        triggerPattern: p.triggerPattern,
        type: "never_activated",
        status: p.status,
        activeActivationRecords: principleActivations.filter(a => a.status === "active"),
      });
    }
  }
  return items;
}

// ── Debt Card Component (Handles its own J.1 confirmation state) ──────────────
function DebtCard({
  item,
  onArchive,
  onDeactivate,
  isProcessing,
}: {
  item: DebtItem;
  onArchive: (item: DebtItem) => Promise<void>;
  onDeactivate: (activationId: string, item: DebtItem) => Promise<void>;
  isProcessing: boolean;
}) {
  const { t } = useTranslation();
  const [confirmAction, setConfirmAction] = useState<"archive" | "deactivate" | null>(null);
  const [selectedActivationId, setSelectedActivationId] = useState<string | null>(null);
  /** The write already sent — a ref, because a double click outruns the re-render. */
  const confirming = useRef(false);
  // A review of this workspace's decision opens this workspace's workbench.
  const workspaceQuery = item.source === null ? "" : `&workspaceRef=${encodeURIComponent(item.source.workspaceRef)}`;

  const handleArchiveClick = () => {
    setConfirmAction("archive");
  };

  const handleDeactivateClick = (activationId: string) => {
    setSelectedActivationId(activationId);
    setConfirmAction("deactivate");
  };

  const handleCancel = () => {
    setConfirmAction(null);
    setSelectedActivationId(null);
  };

  const handleConfirm = async () => {
    // Two clicks of one instant are one command (§9.1 重复点击): the disabled
    // button only guards after a re-render, which a double click outruns.
    if (confirming.current) return;
    confirming.current = true;
    try {
      if (confirmAction === "archive") {
        await onArchive(item);
      } else if (confirmAction === "deactivate" && selectedActivationId) {
        await onDeactivate(selectedActivationId, item);
      }
      setConfirmAction(null);
      setSelectedActivationId(null);
    } finally {
      confirming.current = false;
    }
  };

  // Render natural language reason based on debt type
  const renderReason = () => {
    if (item.type === "never_activated") {
      return (
        <span className="text-ink-2">
          {t("pages.debt.reasonNeverActivated")}
        </span>
      );
    }
    if (item.type === "stagnant") {
      return (
        <span className="text-ink-2">
          {t("pages.debt.reasonStagnant")}
          {item.daysSince !== undefined && (
            <span className="text-amber font-semibold ml-1">
              ({t("pages.debt.daysSinceAgo", { count: item.daysSince })})
            </span>
          )}
        </span>
      );
    }
    return null;
  };

  const isStagnant = item.type === "stagnant";

  return (
    <article
      className="p-5 bg-panel border border-line rounded-[6px] hover:border-line-2 transition-colors relative"
      aria-label={t("pages.debt.principleAriaLabel", { id: item.id })}
    >
      <div className="flex flex-col md:flex-row md:items-start gap-4">
        {/* Left Section: Details */}
        <div className="flex-1 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`font-mono text-eyebrow uppercase px-2 py-0.5 rounded ${
                isStagnant
                  ? "bg-amber/10 text-amber"
                  : "bg-danger/10 text-danger"
              }`}
            >
              {isStagnant ? t("pages.focus.summaryStagnation") : t("components.sidebar.debt")}
            </span>
            {item.source !== null && <SourceChip source={item.source} className="shrink-0" />}
          </div>

          {/* Principle content */}
          <div className="space-y-1">
            <p className="text-ink text-reading font-medium leading-relaxed">
              {item.text}
            </p>
            {item.triggerPattern && (
              <p className="text-ink-3 text-body leading-relaxed">
                {t("pages.debt.triggerLabel", { defaultValue: "触发条件：" })} {item.triggerPattern}
              </p>
            )}
          </div>

          {/* Natural language debt reason */}
          <div className="flex items-start gap-2 pt-1">
            <AlertTriangle className="w-4 h-4 text-amber shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-body leading-relaxed">
              <span className="font-semibold text-ink-3">{t("pages.debt.suggestedAction")}: </span>
              {renderReason()}
            </div>
          </div>
          <TechnicalDetails testId={`debt-technical-${item.id}`}>
            <TechnicalRow label="principleId" value={item.id} />
          </TechnicalDetails>
        </div>

        {/* Right Section: Actions */}
        <div className="flex flex-col gap-2 shrink-0 md:w-48">
          {isStagnant ? (
            <Link to={item.approvalId ? "/workbench?review=" + encodeURIComponent("approval:" + item.approvalId) + workspaceQuery : "/workbench" + (workspaceQuery ? `?${workspaceQuery.slice(1)}` : "")}
              className="w-full inline-flex items-center justify-center border border-gov bg-gov text-paper rounded-[3px] px-[14px] py-[6px] text-caption focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
              data-testid={`review-btn-${item.id}`}>
              {t("pages.debt.actionReview")}
            </Link>
          ) : !confirmAction ? (
            <>
              {/* Archive Action */}
              <button
                onClick={handleArchiveClick}
                disabled={isProcessing}
                className="w-full inline-flex items-center justify-center gap-1.5 border border-line bg-surface text-ink hover:border-line-2 transition-colors rounded-[3px] px-[14px] py-[6px] text-caption focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
                data-testid={`archive-btn-${item.id}`}
              >
                <Archive className="w-4 h-4 text-ink-3" aria-hidden="true" />
                {t("pages.debt.actionArchive")}
              </button>

              {/* Deactivate Channel Actions (if any active activations exist) */}
              {item.activeActivationRecords && item.activeActivationRecords.length > 0 ? (
                item.activeActivationRecords.map((ar) => (
                  <button
                    key={ar.activationId}
                    onClick={() => handleDeactivateClick(ar.activationId)}
                    disabled={isProcessing}
                    className="w-full inline-flex items-center justify-center gap-1.5 border border-danger/20 bg-surface text-danger hover:bg-danger/5 transition-colors rounded-[3px] px-[14px] py-[6px] text-caption focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
                    data-testid={`deactivate-btn-${ar.activationId}`}
                  >
                    <Trash2 className="w-4 h-4 text-danger/80" aria-hidden="true" />
                    {t("pages.debt.actionDeactivate")} ({ar.channel})
                  </button>
                ))
              ) : (
                /* Demote action: disabled placeholder since no API route exists yet */
                <button
                  disabled
                  className="w-full inline-flex items-center justify-center gap-1.5 border border-line bg-surface/50 text-ink-4 cursor-not-allowed rounded-[3px] px-[14px] py-[6px] text-caption"
                  title={t("pages.debt.demoteTooltip")}
                >
                  {t("pages.debt.actionKeep")}
                </button>
              )}
            </>
          ) : (
            /* J.1 Inline Confirmation Bar */
            <div
              className="flex flex-col gap-2 p-3 bg-surface border border-amber/20 rounded-[4px] w-full"
              role="alert"
              data-testid={`confirm-bar-${item.id}`}
            >
              <p className="text-ink-2 text-[12px] leading-relaxed">
                {confirmAction === "archive"
                  ? t("pages.debt.confirmArchive")
                  : t("pages.debt.confirmDeactivate")}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="default"
                  size="sm"
                  onClick={handleConfirm}
                  disabled={isProcessing}
                  className="flex-1 text-[12px] py-1"
                  data-testid={`confirm-btn-${item.id}`}
                >
                  {t("common.confirm")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCancel}
                  className="flex-1 text-[12px] py-1"
                >
                  {t("common.cancel")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

// ── Main Page Component ──────────────────────────────────────────────────────
export function DebtPage() {
  const { t } = useTranslation();
  const { catalog } = useConsoleTargetState();
  const scopeKey = useReadScopeKey(true);
  const [loadingState, setLoadingState] = useState<"loading" | "loaded" | "error">("loading");
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [debtItems, setDebtItems] = useState<DebtItem[]>([]);
  // The workspaces of the scope that did not answer one of the three reads.
  const [unread, setUnread] = useState<{ failed: readonly MergedSource<unknown>[]; read: { ok: number; total: number } } | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  const loadData = useCallback(async () => {
    setLoadingState("loading");
    setErrorMessage(null);

    try {
      // Three merged reads across the scope (each workspace's own whole
      // answer) — else the one workspace's own answers through the route's
      // own fetchers. Each answer is validated where it is read.
      const [principlesRead, activationsRead, govQueueRead] = await Promise.all([
        readScoped<PrinciplesListData>("/api/principles?filter=all", validatePrinciplesList, { one: () => fetchPrinciples("all"), across: true }),
        readScoped<ActivationsData>("/api/activations", validateActivations, { one: () => fetchAllActivations(), across: true }),
        readScoped<GovernanceQueueData>("/api/governance/queue", validateGovernanceQueue, { one: fetchGovernanceQueue, across: true }),
      ]);
      const failedRead = [principlesRead, activationsRead, govQueueRead].find((read) => read.failure !== null);
      if (failedRead !== undefined) {
        setLoadingState("error");
        setErrorMessage(failedRead.failure?.message || "Failed to read the principles, their activations and the governance queue");
        return;
      }

      // A workspace that did not answer one of the reads is named — never judged on the others.
      const failed: MergedSource<unknown>[] = [];
      const note = (source: MergedSource<unknown>): void => { if (!failed.some((known) => known.workspaceRef === source.workspaceRef)) failed.push(source); };
      for (const read of [principlesRead, activationsRead, govQueueRead]) for (const source of read.failed) note(source);

      // Each workspace's debt from its OWN three answers, in catalog order.
      const items: DebtItem[] = [];
      let judged = 0;
      for (const { source, data } of principlesRead.answered) {
        const activations = activationsRead.answered.find((answer) => refOf(answer.source) === refOf(source));
        const govQueue = govQueueRead.answered.find((answer) => refOf(answer.source) === refOf(source));
        if (activations === undefined || govQueue === undefined) continue;
        judged += 1;
        items.push(...deriveDebtItems(data.principles, activations.data.activations, govQueue.data, source));
      }

      setDebtItems(items);
      setUnread(failed.length === 0 ? null : { failed, read: { ok: judged, total: judged + failed.length } });
      setLoadedAt(new Date());
      setLoadingState("loaded");
    } catch (e: unknown) {
      setLoadingState("error");
      setErrorMessage(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData, scopeKey]);

  // Archive Action: calls POST /api/principles/:id/archive and triggers J.2 Undo toast.
  // Inside the workspace the principle is a record of.
  const handleArchive = async (item: DebtItem) => {
    setIsProcessing(true);
    const result = await actingAs(item.source, () => archivePrinciple(item.id));

    if (result.success) {
      // Remove it from the local view immediately
      setDebtItems((prev) => prev.filter((entry) => entry.key !== item.key));

      // J.2 Undo Toast: 5 seconds countdown action link
      toast.success(t("pages.debt.archiveSuccess"), {
        description: t("pages.activation.disableSuccessDescription", { id: item.id, defaultValue: `Principle ${item.id} archived` }),
        action: {
          label: t("pages.debt.undoAction"),
          onClick: async () => {
            const undoResult = await actingAs(item.source, () => unarchivePrinciple(item.id));
            if (undoResult.success) {
              toast.success(t("pages.debt.undoSuccess"));
              loadData(); // Reload to restore the principle in list
            } else {
              toast.error(t("pages.debt.undoFailed"));
            }
          },
        },
        duration: 5000,
      });
    } else {
      toast.error(t("pages.debt.archiveFailed"), {
        description: result.error,
        duration: 8000,
      });
    }
    setIsProcessing(false);
  };

  // Deactivate Action: calls POST /api/activations/:id/disable inside the workspace that holds the record
  const handleDeactivate = async (activationId: string, item: DebtItem) => {
    setIsProcessing(true);
    const result = await actingAs(item.source, () => disableActivation(activationId));

    if (result.success) {
      // Update local state by filtering out this deactivated record
      setDebtItems((prev) =>
        prev
          .map((entry) => {
            if (entry.key !== item.key) return entry;
            const updatedActivations = entry.activeActivationRecords?.filter(
              (ar) => ar.activationId !== activationId
            );
            return {
              ...entry,
              activeActivationRecords: updatedActivations,
            };
          })
      );

      toast.success(t("pages.debt.deactivateSuccess"), {
        description: t("pages.activation.disableSuccessDescription", { id: item.id }),
        duration: 5000,
      });
      loadData(); // reload fresh state
    } else {
      toast.error(t("pages.debt.deactivateFailed"), {
        description: result.error,
        duration: 8000,
      });
    }
    setIsProcessing(false);
  };

  // ── Loading state ──────────────────────────────────────────────────────────
  if (loadingState === "loading") {
    return (
      <PageShell width="standard">
        <PageLoading cardCount={3} label={t("common.loading")} />
      </PageShell>
    );
  }

  // ── Error state (ERR-002: degradation with explanation) ────────────────────
  if (loadingState === "error") {
    return (
      <PageShell width="standard">
        <div className="font-mono text-[12px] tracking-[0.14em] text-ink-3 uppercase mb-3">
          {t("pages.debt.eyebrow")}
        </div>
        <h1 className="text-display font-semibold tracking-tight text-ink mb-2">
          {t("pages.debt.title")}
        </h1>
        <div className="mt-6">
          <StatePanel
            kind="unreachable"
            title={t("pages.debt.loadError")}
            body={describeApiError(errorMessage).text}
            technical={describeApiError(errorMessage).technical ?? undefined}
            action={{ label: t("common.retry"), onClick: () => { void loadData(); } }}
            testId="debt-error-state"
          />
        </div>
      </PageShell>
    );
  }

  // ── Loaded state ───────────────────────────────────────────────────────────
  return (
    <PageShell width="standard">
      <div className="space-y-6">
        {/* Layer 1: Title & Subtitle */}
        <div>
          <div className="mb-3 flex items-baseline justify-between gap-3">

            <FreshnessStamp at={loadedAt} />
          </div>
          <h1 className="text-display font-semibold tracking-tight text-ink mb-2">
            {t("pages.debt.title")}
          </h1>
          <p className="text-ink-3 text-[14px] max-w-[760px] leading-relaxed">
            {t("pages.debt.subtitle")}
          </p>
        </div>

        {/* What could not be read across the scope, before anything is judged over it. */}
        {unread !== null && (
          <ReadScopeNotice failed={unread.failed} read={unread.read} onRetry={() => { void loadData(); }} catalog={catalog} />
        )}

        {/* Section List */}
        <section aria-label={t("pages.debt.listAriaLabel")} className="space-y-[14px]">
          {debtItems.length > 0 ? (
            <>
              <SectionTitle id="section-debt-list">
                {t("pages.debt.itemsToReview", { count: debtItems.length })}
              </SectionTitle>
              <div className="space-y-[14px]">
                {debtItems.map((item) => (
                  <DebtCard
                    key={item.key}
                    item={item}
                    onArchive={handleArchive}
                    onDeactivate={handleDeactivate}
                    isProcessing={isProcessing}
                  />
                ))}
              </div>
            </>
          ) : (
            /* A workspace that did not answer is named above — its debt is not "none". */
            unread === null ? (
            <StatePanel
              kind="empty"
              title={t("pages.debt.emptyTitle")}
              body={t("pages.debt.emptyDescription")}
              action={{ label: t("pages.debt.emptyAction"), to: "/principles" }}
              testId="debt-empty-state"
            />
            ) : null
          )}
        </section>
      </div>
    </PageShell>
  );
}
