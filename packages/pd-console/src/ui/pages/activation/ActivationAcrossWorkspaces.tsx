/**
 * 「生效情况」 across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.5 / §3.1.7 / §4.2 / §4.3).
 *
 * In the all-hosts scope the page is the scope's: every activation record
 * stamped with the workspace it is a record of, and — because a whole-
 * workspace fact or control stands for one workspace only — one panel per
 * workspace, holding that workspace's own pause state and enforcement and
 * acting inside that workspace alone. The counts are each workspace's own and
 * are never added up across workspaces: the same principle may run in several.
 *
 * A row's action is already bound to its object, so no workspace is picked
 * again: disabling a record goes to the workspace whose record it is.
 * Everything else a record has — its rule events, its owner review, its
 * revision — is read in that workspace's own full page, which the row opens.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { StatePanel } from "../../components/ui/state-panel.js";
import { Button } from "../../components/ui/button.js";
import { disableActivation } from "../../api.js";
import type { ActivationRecord, ActivationsData } from "../../api.js";
import { validateActivations, validateActivationRecord } from "../../utils/validators.js";
import type { MergedSource } from "../../utils/console-target.js";
import { useConsoleTargetState, actingAs } from "../../utils/console-target-store.js";
import { readScoped, useReadScopeKey, type ReadFailure, type StampedRow, type WorkspaceAnswer } from "../../utils/scope-read.js";
import { ReadScopeNotice } from "../../components/scope/read-scope-notice.js";
import { SourceChip } from "../../components/scope/source-chip.js";
import { formatDate } from "../../utils/format-date.js";
import { ActivationHeader, EnforcementStatusPanel, GlobalPausePanel, activationActionLabel, getChannelLabel } from "./activation-panels.js";

/** The same route the one-workspace page reads; across the scope it is the server's merged read. */
const ACTIVATIONS_PATH = "/api/activations?view=reviewed-prompts";

type Row = StampedRow<ActivationRecord>;

/** One record's key: the activation id inside its workspace — the same id in another workspace is another record. */
const keyOf = (row: Row): string => `${row.source?.workspaceRef ?? ""}.${row.row.activationId}`;
const refOf = (row: Row): string => row.source?.workspaceRef ?? "";

const DATETIME_OPTS: Intl.DateTimeFormatOptions = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" };

function ActivationRow({ row, onDisable, disabling }: {
  row: Row;
  onDisable: (row: Row) => void;
  disabling: boolean;
}) {
  const { t, i18n } = useTranslation();
  const record = row.row;
  const [confirming, setConfirming] = useState(false);
  return (
    <article
      data-testid="activation-row"
      data-activation={record.activationId}
      data-workspace={refOf(row)}
      data-status={record.status}
      className="relative bg-panel border border-line border-l-[3px] border-l-ink-3 rounded-[6px] px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-3">
        {row.source !== null && <SourceChip source={row.source} className="shrink-0" />}
        <div className="min-w-0 flex-1">
          <p className="text-body font-medium text-ink break-words">
            {record.reviewedPromptPreview?.trim() || record.principleId}
          </p>
          <p className="text-caption text-ink-3">
            {activationActionLabel(record.action, t)}
            {" · "}
            {getChannelLabel(record.channel, t)}
            {record.activatedAt ? ` · ${t("pages.activation.activatedAtLabel")} ${formatDate(record.activatedAt, i18n.language, DATETIME_OPTS)}` : ""}
            {record.status === "deactivated" ? ` · ${t("pages.activation.statusDeactivated")}` : ""}
          </p>
        </div>
        {record.status === "active" && (confirming ? (
          <>
            <span className="text-caption text-ink-2">{t("pages.activation.confirmDisable")}</span>
            <Button variant="outline" size="sm" disabled={disabling} onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
            <Button variant="destructive" size="sm" disabled={disabling} data-testid="activation-row-confirm" onClick={() => onDisable(row)}>
              {disabling ? t("pages.activation.disabling") : t("common.confirm")}
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" disabled={disabling} data-testid="activation-row-disable" onClick={() => setConfirming(true)}>
            {t("pages.activation.disableAction")}
          </Button>
        ))}
        <Link
          to={{ pathname: "/activation", search: `workspaceRef=${encodeURIComponent(refOf(row))}&activationId=${encodeURIComponent(record.activationId)}` }}
          className="text-gov text-body underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
          data-testid="activation-row-open"
        >
          {t("common.view")} →
        </Link>
      </div>
    </article>
  );
}

export function ActivationAcrossWorkspaces() {
  const { t } = useTranslation();
  const { catalog } = useConsoleTargetState();
  const scopeKey = useReadScopeKey(true);
  const [rows, setRows] = useState<readonly Row[]>([]);
  // Each workspace's own whole answer: its pause state, its enforcement, its reason.
  const [answered, setAnswered] = useState<readonly WorkspaceAnswer<ActivationsData>[]>([]);
  const [unread, setUnread] = useState<{ failed: readonly MergedSource<ActivationsData>[]; read: { ok: number; total: number } | null }>({ failed: [], read: null });
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [disabling, setDisabling] = useState<ReadonlySet<string>>(new Set());
  /** The writes already sent — a set in a ref, because a double click outruns the re-render. */
  const inFlight = useRef<Set<string>>(new Set());
  const epoch = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const ticket = ++epoch.current;
    setLoading(true);
    setFailure(null);
    try {
      const result = await readScoped<ActivationsData, ActivationRecord>(ACTIVATIONS_PATH, validateActivations,
        { list: { field: "activations", validateItem: validateActivationRecord }, across: true });
      // An answer that lands after the scope or the request moved is not shown under it.
      if (ticket !== epoch.current) return;
      if (result.failure !== null) { setFailure(result.failure); return; }
      setRows(result.rows);
      setAnswered(result.answered);
      setUnread({ failed: result.failed, read: result.read });
    } catch (error) {
      if (ticket !== epoch.current) return;
      setFailure({ message: error instanceof Error ? error.message : "unknown_error", code: undefined, nextAction: undefined });
    } finally {
      if (ticket === epoch.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { epoch.current++; };
  }, [load, attempt, scopeKey]);

  const handleDisable = useCallback(async (row: Row): Promise<void> => {
    const key = keyOf(row);
    // Two clicks of one instant are one command (§9.1 重复点击): the disabled
    // button only guards after a re-render, which a double click outruns.
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setDisabling((previous) => new Set(previous).add(key));
    // To the workspace whose record it is — never to the one holding the same id.
    const result = await actingAs(row.source, () => disableActivation(row.row.activationId));
    if (result.success) {
      toast.success(t("pages.activation.disableSuccess"), { description: t("pages.activation.disableSuccessDescription", { id: row.row.principleId }), duration: 5000 });
      setRows((previous) => previous.map((entry): Row => (keyOf(entry) === key ? { ...entry, row: { ...entry.row, status: "deactivated" } } : entry)));
    } else {
      toast.error(t("pages.activation.disableFailed"), { description: result.error, duration: 8000 });
      if (result.nextAction) toast.info(result.nextAction, { duration: 8000 });
    }
    inFlight.current.delete(key);
    setDisabling((previous) => { const next = new Set(previous); next.delete(key); return next; });
  }, [t]);

  if (loading) {
    return <PageShell width="table"><div className="max-w-[880px]"><ActivationHeader t={t} /><PageLoading cardCount={4} label={t("common.loading")} /></div></PageShell>;
  }
  if (failure !== null) {
    return (
      <PageShell width="table">
        <div className="max-w-[880px]">
          <ActivationHeader t={t} />
          <div className="mt-6">
            <StatePanel kind="unreachable" title={t("pages.activation.loadError")} body={failure.message}
              action={{ label: t("common.retry"), onClick: () => setAttempt((current) => current + 1) }} testId="activation-error-state" />
          </div>
        </div>
      </PageShell>
    );
  }

  const active = rows.filter((row) => row.row.status === "active");
  const pendingRuleCode = active.filter((row) => row.row.action === "code_tool_hook_shadow_activate" && row.row.enforcement !== "safety_isolated");
  const safetyAlerts = active.filter((row) => row.row.channel === "code_tool_hook" && row.row.enforcement === "safety_isolated");
  const ordinaryActive = active.filter((row) => !pendingRuleCode.includes(row) && !safetyAlerts.includes(row));
  const inactive = rows.filter((row) => row.row.status === "inactive" || row.row.status === "deactivated");
  const neverActivated = rows.filter((row) => row.row.activatedAt === null && row.row.status !== "inactive" && row.row.status !== "deactivated");
  const countOf = (ref: string, list: readonly Row[]): number => list.filter((row) => refOf(row) === ref).length;
  const liveRulesOf = (ref: string): boolean => rows.some((row) => refOf(row) === ref && row.row.action === "code_tool_hook_live_activate");
  const disableRow = (row: Row): void => { void handleDisable(row); };

  return (
    <PageShell width="table">
      <div className="max-w-[880px]">
        <ActivationHeader t={t} />
        <p className="mb-4 text-caption text-ink-3" data-testid="activation-across-intro">{t("pages.activation.acrossIntro")}</p>

        {/* What could not be read across the scope, before anything counted over it. */}
        <ReadScopeNotice failed={unread.failed} read={unread.read} onRetry={() => setAttempt((current) => current + 1)} catalog={catalog} />

        {/* 1. One panel per workspace: its own pause state and enforcement, acting inside it alone. */}
        <section className="mt-6 space-y-4" aria-labelledby="section-workspaces">
          <SectionTitle id="section-workspaces">{t("pages.activation.sectionWorkspaces")}</SectionTitle>
          {answered.map(({ source, data }) => {
            const ref = source?.workspaceRef ?? "";
            // The route answers a workspace it could not read with `status: degraded` and the reason.
            const read = data.status === "ok";
            return (
              <div key={ref} className="rounded-[8px] border border-line bg-panel/60 px-4 py-3" data-testid="activation-workspace" data-workspace={ref} data-read={read ? "true" : "false"}>
                <div className="flex flex-wrap items-center gap-3">
                  {source !== null && <SourceChip source={source} className="shrink-0" />}
                  {read ? (
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption tabular-nums text-ink-2">
                      <span>{t("pages.activation.summaryLive", { count: countOf(ref, ordinaryActive) })}</span>
                      <span>{t("pages.activation.summaryPending", { count: countOf(ref, pendingRuleCode) })}</span>
                      <span>{t("pages.activation.summaryAlerts", { count: countOf(ref, safetyAlerts) })}</span>
                    </div>
                  ) : (
                    // Not read: no count is printed over what was not read (未知不显示为零).
                    <span className="text-caption text-amber" data-testid="activation-workspace-unread">{t("pages.activation.workspaceUnread")}</span>
                  )}
                  <Link to={{ pathname: "/activation", search: `workspaceRef=${encodeURIComponent(ref)}` }}
                    className="ml-auto text-gov text-body underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
                    data-testid="activation-workspace-open">
                    {t("pages.activation.viewWorkspace")} →
                  </Link>
                </div>
                <GlobalPausePanel address={source} state={data.globalPause} hasLiveRules={liveRulesOf(ref)} reload={load} />
                {data.enforcement?.state !== "healthy" && <EnforcementStatusPanel enforcement={data.enforcement} />}
                {data.reason && (
                  <div className="mt-3 border-l-2 border-amber bg-surface/60 px-3 py-2 text-body text-ink-3" data-testid="activation-workspace-degraded">{data.reason}</div>
                )}
              </div>
            );
          })}
        </section>

        {(safetyAlerts.length > 0 || pendingRuleCode.length > 0 || ordinaryActive.length > 0) && (
          <div className="mb-4 mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-line py-2.5 text-caption tabular-nums" data-testid="activation-status-strip">
            {safetyAlerts.length > 0 && (
              <a href="#section-safety-alerts" className="inline-flex items-center gap-1.5 font-medium text-danger hover:underline">
                <span className="h-1.5 w-1.5 rounded-full bg-danger" aria-hidden="true" />
                {t("pages.activation.summaryAlerts", { count: safetyAlerts.length })}
              </a>
            )}
            {pendingRuleCode.length > 0 && (
              <a href="#section-pending-rulecode" className="inline-flex items-center gap-1.5 font-medium text-amber hover:underline">
                <span className="h-1.5 w-1.5 rounded-full bg-amber" aria-hidden="true" />
                {t("pages.activation.summaryPending", { count: pendingRuleCode.length })}
              </a>
            )}
            {ordinaryActive.length > 0 && (
              <a href="#section-active" className="inline-flex items-center gap-1.5 text-ink-2 hover:text-ink hover:underline">
                <span className="h-1.5 w-1.5 rounded-full bg-gov" aria-hidden="true" />
                {t("pages.activation.summaryLive", { count: ordinaryActive.length })}
              </a>
            )}
          </div>
        )}

        {/* 2. Pending decisions & safety alerts first */}
        {safetyAlerts.length > 0 && (
          <section className="mt-8" aria-labelledby="section-safety-alerts">
            <SectionTitle id="section-safety-alerts">{t("pages.activation.safetyAlerts")}</SectionTitle>
            <p className="mb-3 text-caption text-danger">{t("pages.activation.safetyAlertsDescription")}</p>
            <div className="space-y-3">
              {safetyAlerts.map((row) => <ActivationRow key={keyOf(row)} row={row} onDisable={disableRow} disabling={disabling.has(keyOf(row))} />)}
            </div>
          </section>
        )}
        {pendingRuleCode.length > 0 && (
          <section className="mt-8" aria-labelledby="section-pending-rulecode">
            <SectionTitle id="section-pending-rulecode">{t("pages.activation.pendingRules")}</SectionTitle>
            <p className="mb-3 text-caption text-ink-3">{t("pages.activation.pendingRulesDescription")}</p>
            <div className="space-y-3">
              {pendingRuleCode.map((row) => <ActivationRow key={keyOf(row)} row={row} onDisable={disableRow} disabling={disabling.has(keyOf(row))} />)}
            </div>
          </section>
        )}

        {/* 3. Ordinary active activations */}
        <section className="mt-8" aria-labelledby="section-active">
          <SectionTitle id="section-active">{t("pages.activation.sectionActive")}</SectionTitle>
          {ordinaryActive.length > 0 ? (
            <div className="mt-3 space-y-3">
              {ordinaryActive.map((row) => <ActivationRow key={keyOf(row)} row={row} onDisable={disableRow} disabling={disabling.has(keyOf(row))} />)}
            </div>
          ) : (
            <div className="text-ink-3 text-body leading-relaxed py-2">
              <p>{t("pages.activation.emptyActive")}</p>
              {pendingRuleCode.length === 0 && safetyAlerts.length === 0 && (
                <Link to="/focus" className="mt-2 inline-block text-body text-gov underline underline-offset-4" data-testid="activation-empty-goto-today">
                  {t("pages.activation.emptyActiveGotoToday")}
                </Link>
              )}
            </div>
          )}
        </section>

        {/* 4. Collapsed archive for inactive & never-activated records */}
        {(inactive.length > 0 || neverActivated.length > 0) && (
          <details className="group mt-8 rounded-[8px] border border-line bg-panel/60 px-4 py-3">
            <summary className="flex cursor-pointer list-none items-center justify-between text-body font-medium text-ink-2 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
              <span>{t("pages.activation.archiveSummary", { count: inactive.length + neverActivated.length })}</span>
              <span className="text-caption text-ink-4 transition-transform group-open:rotate-90" aria-hidden="true">▸</span>
            </summary>
            <div className="mt-4 space-y-2.5">
              {inactive.map((row) => <ActivationRow key={keyOf(row)} row={row} onDisable={disableRow} disabling={disabling.has(keyOf(row))} />)}
              {neverActivated.filter((row) => row.row.status !== "inactive" && row.row.status !== "deactivated").map((row) => (
                <article key={keyOf(row)} data-testid="activation-row-never" data-workspace={refOf(row)} className="relative bg-panel border border-amber/20 border-l-[3px] border-l-amber rounded-[6px] px-4 py-3 text-ink-2 text-sm leading-relaxed">
                  {row.source !== null && <SourceChip source={row.source} className="mr-2 shrink-0" />}
                  <span className="font-medium text-ink">{t("pages.activation.neverActivatedCard")}</span>
                  {" — "}{row.row.principleId}
                </article>
              ))}
            </div>
          </details>
        )}
      </div>
    </PageShell>
  );
}
