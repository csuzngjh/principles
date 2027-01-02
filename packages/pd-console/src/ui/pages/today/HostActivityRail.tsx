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
import type { ConsoleCatalog, ConsoleTarget } from "../../utils/console-target.js";
import { parseIngestionFlowStatus, type FlowMetricData, type IngestionFlowStatusData } from "../../api-pain-perception.js";
import { validateEvidenceChain } from "../../utils/validators.js";
import { validateEvidenceChainRecord, type EvidenceChainData, type EvidenceChainRecordData } from "../../utils/validators/evidence-chain.js";
import { parseRuleActivitySummary, type UiRuleActivity, type UiRuleActivitySummary } from "../activation/rule-activity.js";
import { enumLabel } from "../../utils/enum-labels.js";
import { formatDate } from "../../utils/format-date.js";
import { sourceFailureText } from "../../components/scope/read-scope-notice.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { SourceChip } from "../../components/scope/source-chip.js";

type Translate = (key: string, options?: Record<string, unknown>) => string;
type ActiveScope = Exclude<ReturnType<typeof readScopeOf>, { readonly kind: "single" }>;
type HostTone = "attention" | "ok" | "muted";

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
  return metric.reason === null ? t("pages.today.rail.unavailable") : t("pages.today.rail.interactionsUnavailable");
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

/**
 * The correspondence strip under the spread. A single-workspace instance has
 * no rail — the day's reading stands alone rather than showing an empty strip.
 */
export function HostActivityRail() {
  const state = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(state), [state]);
  if (scope.kind === "single" || state.catalog === null) return null;
  return <HostActivityLetters scope={scope} catalog={state.catalog} />;
}

function HostActivityLetters({ scope, catalog }: { readonly scope: ActiveScope; readonly catalog: ConsoleCatalog }) {
  const { t, i18n } = useTranslation();
  const flow = useTargetReads<IngestionFlowStatusData>({ path: "/api/ingestion/flow-status", validate: parseIngestionFlowStatus });
  const chain = useScopeRead<EvidenceChainData, EvidenceChainRecordData>({
    path: "/api/evidence-chain", field: "records", validate: validateEvidenceChain, validateItem: validateEvidenceChainRecord,
  });
  const rules = useTargetReads<UiRuleActivitySummary>({ path: "/api/rule-policy/activity", validate: parseRuleActivitySummary });
  const [expandedKey, setExpandedKey] = React.useState<string | null>(null);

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
  const chainRowsOf = (host: string, target: ConsoleTarget): readonly EvidenceChainRecordData[] =>
    chain.rows.filter(({ row, source }) => row.hostKind === host && source?.workspaceRef === target.workspaceRef).map(({ row }) => row);

  /**
   * The one-line brief under a host's name. It is derived only from the real
   * reads above — loading says so, an unreadable source says so, and an empty
   * history is never dressed as "running smoothly".
   */
  const summarizeHost = (host: string, hostTargets: readonly ConsoleTarget[]): { brief: string; tone: HostTone } => {
    const readable = hostTargets.filter((target) => target.readable);
    if (readable.length === 0) return { brief: t("pages.today.rail.unavailable"), tone: "attention" };
    const perWorkspace = readable.map((target) => ({
      target,
      flowRead: flow.reads.find((read) => read.target?.workspaceRef === target.workspaceRef),
      ruleRead: rules.reads.find((read) => read.target?.workspaceRef === target.workspaceRef),
    }));
    if (chain.status === "loading" || perWorkspace.some(({ flowRead, ruleRead }) =>
      flowRead === undefined || flowRead.status === "loading" || ruleRead === undefined || ruleRead.status === "loading")) {
      return { brief: t("pages.today.rail.checking"), tone: "muted" };
    }
    let leadParts: string[] | null = null;
    let failed = false;
    let hasActivity = false;
    let needsReview = false;
    // Every readable workspace of the host contributes to the health tone; the
    // collapsed brief carries the first workspace's own facts plus how many
    // more workspaces are bound here (never a cross-workspace sum).
    for (const { target, flowRead, ruleRead } of perWorkspace) {
      const parts: string[] = [];
      let workspaceFailed = false;
      const metric = flowRead !== undefined && flowRead.status === "ok" && flowRead.data !== null
        ? flowRead.data.metrics.userTurns[host as keyof typeof flowRead.data.metrics.userTurns]
        : undefined;
      if (metric === undefined) {
        workspaceFailed = true;
        parts.push(t("pages.today.rail.unavailable"));
      } else {
        if (metric.status === "unavailable") workspaceFailed = true;
        parts.push(`${t("pages.today.rail.interactionLabel")}${interactionLine(metric, t)}`);
        if (metric.status === "known" && ((metric.value ?? 0) > 0 || (metric.knownLowerBound ?? 0) > 0)) hasActivity = true;
      }
      let progressStep: EvidenceChainRecordData | null = null;
      if (chain.status === "ready") {
        const lost = chain.failed.find((source) => source.workspaceRef === target.workspaceRef);
        if (lost !== undefined) {
          workspaceFailed = true;
          parts.push(t("pages.today.rail.unavailable"));
        } else {
          progressStep = latestRecord(chainRowsOf(host, target).filter((row) => PROGRESS_STATES.has(row.state)));
          parts.push(progressStep === null
            ? t("pages.today.rail.progressNone")
            : enumLabel("evidenceState", progressStep.state, t));
          if (progressStep !== null) hasActivity = true;
        }
      } else {
        workspaceFailed = true;
        parts.push(t("pages.today.rail.unavailable"));
      }
      if (ruleRead === undefined || ruleRead.status !== "ok" || ruleRead.data === null) {
        workspaceFailed = true;
      } else {
        if (ruleRead.data.entries.some((entry) => entry.activity.status === "unavailable")) {
          workspaceFailed = true;
        }
        const checked = ruleRead.data.entries.reduce((sum, entry) => sum + (entry.activity.status === "ok" ? entry.activity.checkedCount : 0), 0);
        if (checked > 0) hasActivity = true;
      }
      failed ||= workspaceFailed;
      if (progressStep?.state === "owner-reviewable") needsReview = true;
      if (leadParts === null) leadParts = parts;
    }
    if (readable.length > 1) {
      const others = readable.length - 1;
      leadParts = [...(leadParts ?? []), others === 1
        ? t("pages.today.rail.otherWorkspacesOne")
        : t("pages.today.rail.otherWorkspaces", { count: others })];
    }
    const tone: HostTone = failed || needsReview ? "attention" : hasActivity ? "ok" : "muted";
    return { brief: (leadParts ?? []).join(" · "), tone };
  };

  return (
    <aside className="today-rail today-host-letters" aria-labelledby="host-activity-title" data-testid="host-activity-rail">
      <div className="today-host-letters-head">
        <h2 id="host-activity-title" className="today-host-letters-title">{t("pages.today.rail.title")}</h2>
        <span className="today-host-letters-count">
          {hosts.length === 1
            ? t("pages.today.rail.sourcesCountOne")
            : t("pages.today.rail.sourcesCount", { count: hosts.length })}
        </span>
      </div>
      {hosts.length === 0 && <p className="today-prose">{t("components.scope.noWorkspaceToView")}</p>}
      {hosts.length > 0 && (
        <div className="today-host-letter-grid">
          {hosts.map((host) => {
            const hostTargets = workspaces.filter((target) => target.hostKinds.includes(host));
            const summary = summarizeHost(host, hostTargets);
            const isOpen = expandedKey === host;
            const panelId = `today-host-detail-${host}`;
            return (
              <div key={host} className="today-host-node" data-testid="host-activity" data-host={host}>
                <button
                  type="button"
                  className="today-host-summary-btn"
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  onClick={() => setExpandedKey(isOpen ? null : host)}
                >
                  <span className={`today-host-dot today-host-dot--${summary.tone}`} aria-hidden="true" />
                  {summary.tone === "attention" && (
                    <span className="sr-only">{t("pages.today.rail.attentionStatus", { defaultValue: "Needs attention" })}</span>
                  )}
                  <span className="today-host-summary-copy">
                    <span className="today-host-summary-name">{t(`components.consoleTarget.hosts.${host}`, { defaultValue: host })}</span>
                    <span className="today-host-summary-brief">{summary.brief}</span>
                  </span>
                </button>
                <div id={panelId} className="today-host-detail-panel" hidden={!isOpen}>
                  <ul className="today-host-workspace-list">
                    {hostTargets.map((target) => (
                      <HostWorkspace key={target.workspaceRef} target={target} host={host} named={workspaces.length > 1}
                        flow={flow.reads.find((read) => read.target?.workspaceRef === target.workspaceRef)}
                        rule={rules.reads.find((read) => read.target?.workspaceRef === target.workspaceRef)}
                        chainRows={chainRowsOf(host, target)}
                        chainLine={chainLine} time={time} notRead={notRead} t={t} />
                    ))}
                  </ul>
                </div>
              </div>
            );
          })}
        </div>
      )}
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
  const metric = flow?.status === "ok" && flow.data !== null
    ? flow.data.metrics.userTurns[host as keyof typeof flow.data.metrics.userTurns] : undefined;
  return (
    <li className="today-host-workspace" data-testid="host-activity-workspace" data-workspace={target.name}>
      {named && <SourceChip source={stampOfTarget(target)} className="today-host-workspace-chip" />}
      {!target.readable ? (
        <p className="today-host-unreadable">{t("components.scope.unreadableTarget", { name: target.name })}</p>
      ) : (
        <dl className="today-host-facts">
          <Row label={t("pages.today.rail.interactionLabel")}>
            {flow === undefined || flow.status === "loading" ? t("pages.today.rail.checking") : flow.status !== "ok" || flow.data === null ? notRead(flow.error) : interactionLine(flow.data.metrics.userTurns[host as keyof typeof flow.data.metrics.userTurns], t)}
            {metric?.status === "unavailable" && metric.reason && (
              <TechnicalDetails testId="host-interaction-technical">
                <TechnicalRow label={t("pages.today.rail.interactionLabel")} value={metric.reason}/>
              </TechnicalDetails>
            )}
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
    <div className="today-host-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
