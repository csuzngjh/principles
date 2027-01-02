/**
 * 采集健康 across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1 / §3.2 / §4.2 / §7).
 *
 * In the all-hosts scope the page is the scope's overview: one card per
 * workspace, because a workspace's three-host ingestion health is its own and
 * is asked of it alone — nothing of one workspace's stands for another's. Each
 * card says, per host, whether ingestion is on and when it last succeeded, or
 * why the host is not wired, and opens that workspace's own full page.
 *
 * A workspace that did not answer in time is named with the reason and never
 * shown as healthy (§3.2: 未知不能填 0).
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { Button } from "../../components/ui/button.js";
import { RefreshCw } from "lucide-react";
import { formatDate } from "../../utils/format-date.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { validateIngestionHealth } from "../../utils/validators.js";
import type { IngestionHealthResultData } from "../../utils/validators.js";
import type { MergedSource } from "../../utils/console-target.js";
import { useConsoleTargetState } from "../../utils/console-target-store.js";
import { stampOfTarget, useTargetReads, type TargetRead } from "../../utils/scope-read.js";
import { ReadScopeNotice } from "../../components/scope/read-scope-notice.js";
import { SourceChip } from "../../components/scope/source-chip.js";
import { DatasetRows, validateDatasetHealth, type Health } from "./DatasetHealth.js";
import { StatusChip } from "./ingestion-parts.js";
import { presentDegradedSection, presentNotWired, type TranslateFn } from "./ingestion-presentation.js";

const HOSTS = ["codex", "workbuddy", "openclaw"] as const;
/**
 * The route collects a workspace's health through the product's own CLI the
 * first time it is asked; the server keeps the answer for a while after. The
 * first read is therefore given longer than a list read — and each card fills
 * in on its own, so no workspace waits for another.
 */
const INGESTION_READ_TIMEOUT_MS = 20_000;

function WorkspaceHealthCard({ read, dataset, hostKind, t }: { read: TargetRead<IngestionHealthResultData>; dataset?: TargetRead<Health>; hostKind: string | null; t: (key: string, options?: Record<string, unknown>) => string }) {
  const {i18n} = useTranslation();
  const stamp = read.target === null ? null : stampOfTarget(read.target);
  const ref = read.target?.workspaceRef ?? "";
  const translate = t as TranslateFn;
  const hosts = HOSTS.filter(host => (read.target === null || read.target.hostKinds.includes(host)) && (hostKind === null || host === hostKind));
  const data = read.status === "ok" ? read.data : null;
  return (
    <section className="rounded-lg border border-line-2 p-4 space-y-3" data-testid="ingestion-workspace" data-workspace={ref} data-status={read.status}>
      <div className="flex flex-wrap items-center gap-3">
        {stamp !== null && <SourceChip source={stamp} className="shrink-0" />}
        {ref !== "" && (
          <Link
            to={{ pathname: "/ingestion-status", search: `workspaceRef=${encodeURIComponent(ref)}` }}
            className="text-gov text-body underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
            data-testid="ingestion-workspace-open"
          >
            {t("pages.ingestionStatus.viewWorkspace")} →
          </Link>
        )}
      </div>
      <h3 className="font-medium text-ink">{t("pages.ingestionStatus.reportTitle")}</h3>
      {read.status === "loading" ? (
        <p className="text-sm text-ink-3" data-testid="ingestion-workspace-loading">{t("common.loading")}</p>
      ) : data === null ? (
        // Not read: said so, with the reason — never "healthy", never zeros.
        <div className="space-y-1" data-testid="ingestion-workspace-unread">
          <p className="text-sm text-amber">{t("pages.ingestionStatus.unreachable")}</p>
          {read.status === "timeout" && <p className="text-sm text-ink-3">{t("components.scope.reason.timeout")}</p>}
          {read.error && <TechnicalDetails testId="ingestion-report-details"><TechnicalRow label={t("pages.ingestionStatus.reason")} value={read.error}/></TechnicalDetails>}
        </div>
      ) : data.status === "unknown" ? (
        // Could not be determined: the reason is shown, never a state.
        <div className="space-y-1" data-testid="ingestion-workspace-unknown">
          <p className="text-sm text-amber">{t("pages.ingestionStatus.unreachable")}</p>
          {data.reason && <TechnicalDetails testId="ingestion-report-details"><TechnicalRow label={t("pages.ingestionStatus.reason")} value={data.reason}/></TechnicalDetails>}
        </div>
      ) : (
        <ul className="space-y-2 text-sm">
          {hosts.flatMap((host) => {
            const row = data.ingestion?.[host];
            if (row === undefined) return [<li key={host} className="text-ink-3">{t(`pages.ingestionStatus.host.${host}`)} · {t("pages.ingestionStatus.reportMissingHost")}</li>];
            const checkpointIssue = row.status === "monitored" && "reason" in row.checkpoints ? presentDegradedSection(row.checkpoints, translate) : null;
            const liveIssue = row.status === "monitored" && "reason" in row.liveOnly ? presentDegradedSection(row.liveOnly, translate) : null;
            return [
              <li key={host} className="flex flex-wrap items-center gap-2" data-testid={`ingestion-host-${host}`} data-workspace={ref} data-state={row.status === "monitored" ? row.ingestionFlag.state : "not_wired"}>
                <span className="font-medium text-ink-1">{t(`pages.ingestionStatus.host.${host}`)}</span>
                {row.status === "monitored" ? (
                  <>
                    <StatusChip state={row.ingestionFlag.state} />
                    {"reason" in row.checkpoints
                      ? <span className="text-ink-3">{checkpointIssue?.reason.text}</span>
                      : <span className="text-ink-3">{t("pages.ingestionStatus.lastSuccess")}: {row.checkpoints.lastSuccessAt === null ? "—" : formatDate(row.checkpoints.lastSuccessAt,i18n.language,{year:"numeric",month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit"})}</span>}
                    {liveIssue && <span className="text-ink-3">{liveIssue.reason.text}</span>}
                    {[checkpointIssue,liveIssue].some(issue=>issue?.reason.technical || issue?.nextAction.technical) && (
                      <TechnicalDetails testId={`ingestion-row-details-${host}`} className="w-full">
                        {[checkpointIssue,liveIssue].map((issue,index)=>issue && (
                          <div key={index}>
                            {issue.reason.technical && <TechnicalRow label={t("pages.ingestionStatus.reason")} value={issue.reason.technical}/>}
                            {issue.nextAction.technical && <TechnicalRow label={t("pages.ingestionStatus.nextAction")} value={issue.nextAction.technical}/>}
                          </div>
                        ))}
                      </TechnicalDetails>
                    )}
                  </>
                ) : (
                  <span className="text-ink-3">{t("pages.ingestionStatus.notWired")} — {presentNotWired(translate, row).reason.text}</span>
                )}
              </li>,
            ];
          })}
        </ul>
      )}
      <div className="border-t border-line pt-3 space-y-1 text-sm" data-testid="dataset-overview">
        <h3 className="font-medium text-ink">{t("pages.ingestionStatus.datasetTitle")}</h3>
        {dataset === undefined || dataset.status === "loading" ? <p>{t("common.loading")}</p> :
          dataset.status === "ok" && dataset.data !== null ? <DatasetRows health={dataset.data} hosts={hosts} /> :
          <p role="alert">{t("pages.ingestionStatus.datasetError")}</p>}
      </div>
    </section>
  );
}

export function IngestionAcrossWorkspaces() {
  const { t } = useTranslation();
  const { catalog, hostKind } = useConsoleTargetState();
  // The first read takes the server's cached report; a refresh asks past it, for every workspace.
  const [refreshed, setRefreshed] = useState(false);
  const path = refreshed ? "/api/health/ingestion?refresh=1" : "/api/health/ingestion";
  const { reads, settled, reload } = useTargetReads<IngestionHealthResultData>({ path, validate: validateIngestionHealth, across: true, timeoutMs: INGESTION_READ_TIMEOUT_MS });
  const dataset = useTargetReads({path: "/api/ingestion/dataset-health", validate: validateDatasetHealth, across: true});
  const failed: MergedSource<IngestionHealthResultData>[] = [];
  for (const read of reads) {
    if (read.status === "ok" || read.status === "loading" || read.target === null) continue;
    const target = read.target;
    failed.push({
      workspaceRef: target.workspaceRef, bindingRevision: target.bindingRevision, workspaceName: target.name, workspaceHostKinds: [...target.hostKinds],
      status: read.status === "timeout" ? "timeout" : "error", at: read.at ?? "", durationMs: 0,
      reason: read.error ?? "unread", message: null, nextAction: read.nextAction ?? null, data: null,
    });
  }

  return (
    <PageShell width="dashboard">
      <div className="flex items-center justify-between">
        <div>
          <SectionTitle id="section-ingestion-status">{t("pages.ingestionStatus.title")}</SectionTitle>
          <p className="text-sm text-ink-3 mt-1">{t("pages.ingestionStatus.description")}</p>
          <p className="text-xs text-ink-3 mt-1" data-testid="ingestion-across-intro">{t("pages.ingestionStatus.acrossIntro")}</p>
        </div>
        <Button
          variant="outline" size="sm" disabled={!settled}
          onClick={() => { dataset.reload(); if (refreshed) reload(); else setRefreshed(true); }}
          aria-label={t("pages.ingestionStatus.refresh")}
        >
          <RefreshCw size={14} className={settled ? "" : "animate-spin"} aria-hidden />
        </Button>
      </div>
      {/* Which workspaces did not answer — before anything says how they are. */}
      {settled && failed.length > 0 && (
        <div className="my-4">
          <ReadScopeNotice failed={failed} read={{ ok: reads.length - failed.length, total: reads.length }} onRetry={reload} catalog={catalog} />
        </div>
      )}
      {/* The scope's own cards appear at once and fill in each on its own. */}
      {reads.length === 0 ? (
        settled ? <div role="status" className="mt-4 text-sm text-ink-3 space-y-1"><p>{t("components.scope.noWorkspaceToView")}</p><p>{t("pages.ingestionStatus.noWorkspaceHint")}</p></div> : <PageLoading cardCount={3} label={t("common.loading")} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 mt-4">
          {reads.map((read, index) => <WorkspaceHealthCard key={read.target?.workspaceRef ?? String(index)} read={read} dataset={dataset.reads.find(entry => entry.target?.workspaceRef === read.target?.workspaceRef && entry.target?.bindingRevision === read.target?.bindingRevision)} hostKind={hostKind} t={t} />)}
        </div>
      )}
    </PageShell>
  );
}
