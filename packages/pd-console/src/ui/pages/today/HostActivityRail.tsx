/**
 * The right-hand side of 今天 on an aggregate instance
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.2): in one place, per host,
 * the latest actual interaction, the last admitted Pain, the latest progress
 * of the pipeline, and the evidence that rules took effect.
 *
 * Every line is one workspace's own fact, read as that workspace. Nothing is
 * added across workspaces and nothing unread is shown as none: a workspace
 * that did not answer says so with its reason, and a count is printed only
 * over the workspace it was taken in.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import { useTargetReads, useScopeRead, stampOfTarget } from "../../utils/scope-read.js";
import { readScopeOf, useConsoleTargetState } from "../../utils/console-target-store.js";
import type { ConsoleTarget } from "../../utils/console-target.js";
import { parseIngestionFlowStatus, type FlowMetricData, type IngestionFlowStatusData } from "../../api-pain-perception.js";
import { validateEvidenceChain } from "../../utils/validators.js";
import { validateEvidenceChainRecord, type EvidenceChainData, type EvidenceChainRecordData } from "../../utils/validators/evidence-chain.js";
import { parseRuleActivitySummary, type UiRuleActivity, type UiRuleActivitySummary } from "../activation/rule-activity.js";
import { enumLabel } from "../../utils/enum-labels.js";
import { formatDate } from "../../utils/format-date.js";
import { sourceFailureText } from "../../components/scope/read-scope-notice.js";
import { SourceChip } from "../../components/scope/source-chip.js";

type Translate = (key: string, options?: Record<string, unknown>) => string;

const KNOWN_HOSTS: readonly string[] = ["openclaw", "codex", "workbuddy"];

/** The states that say the pipeline is at work on a Pain, or has something to show for it. */
const PROGRESS_STATES: ReadonlySet<string> = new Set([
  "diagnosis-queued", "diagnosis-running", "diagnosis-succeeded", "diagnosis-failed", "diagnosis-retry-wait",
  "candidate-generated", "internalization-pending", "internalization-running", "internalization-failed",
  "internalization-succeeded", "owner-reviewable",
]);

/** The newest of rows by the time they were observed. */
export function latestRecord(rows: readonly EvidenceChainRecordData[]): EvidenceChainRecordData | null {
  return rows.reduce<EvidenceChainRecordData | null>(
    (newest, row) => (newest === null || Date.parse(row.observedAt) > Date.parse(newest.observedAt) ? row : newest), null);
}

/** "近 7 天 N 次交互" — or that none is recorded, or that the number could not be read. Never 0 for an unread number. */
export function interactionLine(metric: FlowMetricData, t: Translate): string {
  if (metric.status === "known") {
    return metric.value === null
      ? t("pages.today.rail.interactionAtLeast", { count: metric.knownLowerBound ?? 0 })
      : t("pages.today.rail.interaction", { count: metric.value });
  }
  if (metric.status === "empty") return t("pages.today.rail.interactionNone");
  return metric.reason === null ? t("pages.today.rail.unavailable") : t("pages.today.rail.unavailableReason", { reason: metric.reason });
}

type LiveActivity = Extract<UiRuleActivity, { readonly status: "ok" }>;

/** What the rules of one workspace did in the window: how often they checked something, and when last. */
export function effectLine(summary: UiRuleActivitySummary, time: (iso: string) => string, t: Translate): string {
  const live: LiveActivity[] = [];
  let unreadable = 0;
  for (const entry of summary.entries) {
    if (entry.activity.status === "ok") live.push(entry.activity);
    else unreadable += 1;
  }
  const count = live.reduce((sum, activity) => sum + activity.checkedCount, 0);
  // Nothing readable at all is not "none happened".
  if (live.length === 0) return unreadable === 0 ? t("pages.today.rail.effectNone") : t("pages.today.rail.unavailable");
  const latestAt = live.reduce<string | null>(
    (newest, activity) => (activity.latestAt !== null && (newest === null || activity.latestAt > newest) ? activity.latestAt : newest), null);
  // Some rules acted and others could not be read: the count is what is known, not the whole.
  const line = count === 0 ? t("pages.today.rail.effectNone") : t("pages.today.rail.effect", { count, time: latestAt === null ? "" : time(latestAt) });
  return unreadable === 0 ? line : `${line} ${t("pages.today.rail.effectPartiallyUnread", { count: unreadable })}`;
}

export function HostActivityRail() {
  const { t, i18n } = useTranslation();
  const state = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(state), [state]);
  const flow = useTargetReads<IngestionFlowStatusData>({ path: "/api/ingestion/flow-status", validate: parseIngestionFlowStatus });
  const chain = useScopeRead<EvidenceChainData, EvidenceChainRecordData>({
    path: "/api/evidence-chain", field: "records", validate: validateEvidenceChain, validateItem: validateEvidenceChainRecord,
  });
  const rules = useTargetReads<UiRuleActivitySummary>({ path: "/api/rule-policy/activity", validate: parseRuleActivitySummary });

  const catalog = state.catalog;
  if (scope.kind === "single" || catalog === null) return null;
  // Which workspaces the rail speaks for: the one viewed, or every bound one.
  const workspaces = scope.kind === "target" ? [scope.target] : catalog.targets;
  // The hosts the scope reads: the viewed workspace's, the tab's own, or every host bound in the catalog.
  const bound = workspaces.flatMap((target) => [...target.hostKinds]);
  const hosts = scope.kind === "all" && scope.hostKind !== null
    ? [scope.hostKind]
    : [...KNOWN_HOSTS.filter((host) => bound.includes(host)), ...[...new Set(bound)].filter((host) => !KNOWN_HOSTS.includes(host)).sort()];

  const time = (iso: string): string => formatDate(iso, i18n.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  const notRead = (reason: string | null | undefined): string => (reason ? t("pages.today.rail.notRead", { reason }) : t("pages.today.rail.unavailable"));
  // The chain is one merged read; a workspace's own lines are only as good as its own answer.
  const chainLine = (ref: string, own: readonly EvidenceChainRecordData[], line: (rows: readonly EvidenceChainRecordData[]) => string): string => {
    if (chain.status === "loading") return t("pages.today.rail.checking");
    if (chain.status !== "ready") return notRead(chain.failure?.message);
    const lost = chain.failed.find((source) => source.workspaceRef === ref);
    return lost === undefined ? line(own) : notRead(sourceFailureText(lost, t));
  };

  return (
    <aside className="today-rail space-y-4" aria-labelledby="host-activity-title" data-testid="host-activity-rail">
      <h2 id="host-activity-title" className="text-subtitle font-semibold text-ink">{t("pages.today.rail.title")}</h2>
      {hosts.length === 0 && <p className="text-body text-ink-3">{t("components.scope.noWorkspaceToView")}</p>}
      {hosts.map((host) => (
        <section key={host} className="rounded-[var(--radius-md)] border border-line bg-panel p-3" data-testid="host-activity" data-host={host}>
          <h3 className="text-body font-medium text-ink">{t(`components.consoleTarget.hosts.${host}`, { defaultValue: host })}</h3>
          <ul className="mt-2 space-y-3">
            {workspaces.filter((target) => target.hostKinds.includes(host)).map((target) => (
              <HostWorkspace key={target.workspaceRef} target={target} host={host} named={workspaces.length > 1}
                flow={flow.reads.find((read) => read.target?.workspaceRef === target.workspaceRef)}
                rule={rules.reads.find((read) => read.target?.workspaceRef === target.workspaceRef)}
                chainRows={chain.rows.filter(({ row, source }) => row.hostKind === host && source?.workspaceRef === target.workspaceRef).map(({ row }) => row)}
                chainLine={chainLine} time={time} notRead={notRead} t={t} />
            ))}
          </ul>
        </section>
      ))}
    </aside>
  );
}

function HostWorkspace(props: {
  readonly target: ConsoleTarget;
  readonly host: string;
  readonly named: boolean;
  readonly flow: ReturnType<typeof useTargetReads<IngestionFlowStatusData>>["reads"][number] | undefined;
  readonly rule: ReturnType<typeof useTargetReads<UiRuleActivitySummary>>["reads"][number] | undefined;
  readonly chainRows: readonly EvidenceChainRecordData[];
  readonly chainLine: (ref: string, own: readonly EvidenceChainRecordData[], line: (rows: readonly EvidenceChainRecordData[]) => string) => string;
  readonly time: (iso: string) => string;
  readonly notRead: (reason: string | null | undefined) => string;
  readonly t: Translate;
}) {
  const { target, host, named, flow, rule, chainRows, chainLine, time, notRead, t } = props;
  return (
    <li className="text-[12px] leading-snug text-ink-2" data-testid="host-activity-workspace" data-workspace={target.name}>
      {named && <SourceChip source={stampOfTarget(target)} className="mb-1" />}
      {!target.readable ? (
        <p>{t("components.scope.unreadableTarget", { name: target.name })}</p>
      ) : (
        <dl className="space-y-1">
          <Row label={t("pages.today.rail.interactionLabel")}>
            {flow === undefined || flow.status === "loading" ? t("pages.today.rail.checking") : flow.status !== "ok" || flow.data === null ? notRead(flow.error) : interactionLine(flow.data.metrics.userTurns[host as keyof typeof flow.data.metrics.userTurns], t)}
          </Row>
          <Row label={t("pages.today.rail.lastPainLabel")}>
            {chainLine(target.workspaceRef, chainRows.filter((row) => row.canonicalPainId?.trim()), (rows) => {
              const pain = latestRecord(rows);
              return pain === null ? t("pages.today.rail.lastPainNone") : t("pages.today.rail.lastPain", { time: time(pain.observedAt) });
            })}
          </Row>
          <Row label={t("pages.today.rail.progressLabel")}>
            {chainLine(target.workspaceRef, chainRows.filter((row) => PROGRESS_STATES.has(row.state)), (rows) => {
              const step = latestRecord(rows);
              return step === null ? t("pages.today.rail.progressNone") : t("pages.today.rail.progress", { stage: enumLabel("evidenceState", step.state, t), time: time(step.observedAt) });
            })}
          </Row>
          <Row label={t("pages.today.rail.effectLabel")}>
            {rule === undefined || rule.status === "loading" ? t("pages.today.rail.checking") : rule.status !== "ok" || rule.data === null ? notRead(rule.error) : effectLine(rule.data, time, t)}
          </Row>
        </dl>
      )}
    </li>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-1.5">
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}
