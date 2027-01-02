import { useCallback, useEffect, useRef, useState } from "react";
import { RuleEvents } from './RuleEvents.js';
import { WorkspaceLink as Link } from "../../components/scope/workspace-link.js";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { fetchRuleActivitySummary } from "../../api.js";
import { Button } from "../../components/ui/button.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import {
  badgeKind,
  badgeLabelKey,
  distributionRef,
  impactSentence,
  momentView,
  notRunningReasonRef,
  outcomeLineParts,
  parseRuleActivitySummary,
  renderEnforcementSentence,
  type BadgeKind,
  type I18nRef,
  type TranslateFn,
  type UiRuleActivityEntry,
  type UiRuleActivitySummary,
  type UiUnavailableItem,
} from "./rule-activity.js";

const OVERVIEW = "pages.rulePolicy.overview";
const IMPACT = "pages.rulePolicy.impact";
/** The level's short name, as the picker lists it. */
const LEVEL_LABEL = "pages.activation.policyEnforcement.start";
const ANCHOR_ID = "rule-overview";

const translateRef = (ref: I18nRef, t: TranslateFn): string => t(ref.key, { ...ref.params });

type OverviewState =
  | { status: "loading" }
  | { status: "error"; reason: string }
  | { status: "ready"; summary: UiRuleActivitySummary };

/** Theme-token classes only. Not-running, unknown and restricted must never look like a running protection. */
const BADGE_CLASS: Readonly<Record<BadgeKind, string>> = {
  live_observe: "border-gov/30 bg-gov/5 text-gov",
  live_remind: "border-gov/30 bg-gov/5 text-gov",
  live_block: "border-gov/30 bg-gov/5 text-gov",
  live_pushback: "border-gov/30 bg-gov/5 text-gov",
  live_restricted: "border-amber/40 bg-amber/10 text-amber",
  shadow: "border-line bg-surface text-ink-2",
  not_running: "border-amber/40 bg-amber/10 text-amber",
  unknown: "border-danger/40 bg-danger/10 text-danger",
};

const BADGE_DOT_CLASS: Readonly<Record<BadgeKind, string>> = {
  live_observe: "bg-gov",
  live_remind: "bg-gov",
  live_block: "bg-gov",
  live_pushback: "bg-gov",
  live_restricted: "bg-amber",
  shadow: "bg-ink-3",
  not_running: "bg-amber",
  unknown: "bg-danger",
};

function formatMomentTime(iso: string, language: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleString(language, { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }
}

function Badge({ kind, entryId, t }: { kind: BadgeKind; entryId: string; t: TranslateFn }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-caption font-medium ${BADGE_CLASS[kind]}`}
      data-testid={`rule-overview-badge-${entryId}`}
      data-badge-kind={kind}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${BADGE_DOT_CLASS[kind]}`} aria-hidden="true" />
            {t(badgeLabelKey(kind))}
    </span>
  );
}

function LabeledLine({ label, children, testId }: { label: string; children: string; testId?: string }) {
  return (
    <p className="mt-2 text-caption text-ink-2" data-testid={testId}>
      <span className="text-ink-3">{label}</span>
      {" "}
      {children}
    </p>
  );
}

function OutcomeLine({ entry, t }: { entry: UiRuleActivityEntry; t: TranslateFn }) {
  const parts = outcomeLineParts(entry);
  if (parts.kind === "unavailable") {
    return (
      <p className="mt-3 rounded-[6px] border-l-2 border-amber bg-surface/60 px-3 py-2 text-caption text-amber" data-testid={`rule-overview-outcome-${entry.activationId}`}>
        {translateRef(parts.message, t)}
      </p>
    );
  }
  if (parts.kind === "sentence") {
    return (
      <div className="mt-3 rounded-[6px] bg-surface/60 px-3.5 py-2.5 text-caption text-ink-2 tabular-nums" data-testid={`rule-overview-outcome-${entry.activationId}`}>
        <p>{translateRef(parts.message, t)}</p>
        {parts.extras.map((extra) => <p key={extra.key} className="mt-0.5 text-ink-3">{translateRef(extra, t)}</p>)}
      </div>
    );
  }
  const joined = parts.parts.map((ref) => translateRef(ref, t)).join(t(parts.separatorKey));
  return (
    <p className="mt-3 rounded-[6px] bg-surface/60 px-3.5 py-2.5 text-caption font-medium text-ink tabular-nums" data-testid={`rule-overview-outcome-${entry.activationId}`}>
      {t(parts.line.key, { parts: joined })}
    </p>
  );
}

function Moments({ entry, t, language }: { entry: UiRuleActivityEntry; t: TranslateFn; language: string }) {
  if (entry.activity.status !== "ok" || entry.activity.moments.length === 0) return null;
  return (
    <div className="mt-3.5" data-testid={`rule-overview-moments-${entry.activationId}`}>
      <h4 className="text-caption font-medium text-ink-3">{t(`${OVERVIEW}.moments.heading`)}</h4>
      <ul className="mt-1.5 space-y-1.5 border-l border-line pl-3">
        {entry.activity.moments.map((moment, index) => {
          const view = momentView(moment, entry.mode);
          const line = t(`${OVERVIEW}.moments.line`, {
            time: formatMomentTime(view.timeIso, language),
            outcome: t(view.outcomeKey),
            what: t(view.what.key, { ...view.what.params }),
          });
          const steps = view.steps.map((step) => (
            step.recognized ? step.name : t(`${OVERVIEW}.moments.unrecognizedStep`, { step: step.name })
          ));
          return (
            <li key={`${view.timeIso}-${index}`} className="text-caption text-ink-2">
              {line}
              {steps.length > 0 && (
                <span className="block text-ink-3">{t(`${OVERVIEW}.moments.missing`, { steps: steps.join(t(`${OVERVIEW}.moments.stepSeparator`)) })}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * What this rule's verdicts prove, in the server's judgement. A live rule whose approved
 * level cannot act gets a notice first: the approved level, why it does nothing, and where
 * to change it. A shadow rule does not act by design, so it keeps its plain sentence.
 * Every rule then states where it is checked, and how its verdicts split when the three
 * numbers are the whole split; none of it says the agent changed.
 */
function ImpactBlock({ entry, t }: { entry: UiRuleActivityEntry; t: TranslateFn }) {
  if (entry.activity.status !== "ok") return null;
  const { impact } = entry.activity;
  const sentence = impactSentence(entry);
  const distribution = distributionRef(impact);
  const restricted = entry.mode === "live" && impact.restriction !== null;
  return (
    <>
      {restricted ? (
        <div className="mt-3 rounded-[6px] border-l-2 border-amber bg-amber/5 px-3.5 py-2.5 text-caption" role="status" data-testid={`rule-overview-restricted-${entry.activationId}`}>
          <p className="font-medium text-ink">{t(`${IMPACT}.restrictedTitle`)}</p>
          <p className="mt-0.5 text-ink-2">{t(`${IMPACT}.approvedLevel`, { level: t(`${LEVEL_LABEL}.${impact.configuredStart}`) })}</p>
          {sentence !== null && <p className="mt-0.5 text-ink-2">{translateRef(sentence, t)}</p>}
          <p className="mt-0.5 text-ink-3">{t(`${IMPACT}.stillRecording`)}</p>
          <Link
            to={`/activation?activationId=${encodeURIComponent(entry.activationId)}`}
            className="mt-1 inline-block text-gov underline underline-offset-4"
            data-testid={`rule-overview-review-${entry.activationId}`}
          >
            {t("pages.today.rules.reviewEnforcement")}
          </Link>
        </div>
      ) : sentence !== null && (
        <p className="mt-2 text-caption text-ink-2" data-testid={`rule-overview-impact-${entry.activationId}`}>{translateRef(sentence, t)}</p>
      )}
      <LabeledLine label={t(`${IMPACT}.checkPointLabel`)} testId={`rule-overview-check-point-${entry.activationId}`}>
        {t(`${IMPACT}.checkPoint.${impact.evaluationPoint}`)}
      </LabeledLine>
      {impact.evaluated > 0 && (
        <>
          {distribution !== null && (
            <p className="mt-1 text-caption text-ink-2 tabular-nums" data-testid={`rule-overview-distribution-${entry.activationId}`}>
              {translateRef(distribution, t)}
            </p>
          )}
          {/* Counts are counts of verdicts; none of them says what the agent did afterwards. */}
          <p className="mt-1 text-caption text-ink-3" data-testid={`rule-overview-behavior-${entry.activationId}`}>{t(`${IMPACT}.behaviorUnknown`)}</p>
        </>
      )}
    </>
  );
}

function EntryCard({ entry, t, language }: { entry: UiRuleActivityEntry; t: TranslateFn; language: string }) {
  const kind = badgeKind(entry);
  const running = entry.runningState;
  const reasonRef = running.state === "not_running" ? notRunningReasonRef(running.reason) : null;
  return (
    <article className="border border-line bg-panel rounded-[8px] p-5 transition-colors hover:border-line-2" data-testid={`rule-overview-card-${entry.activationId}`}>
      <div className="flex items-start justify-between gap-3">
        <h3 className="font-medium text-ink">{entry.title}</h3>
        <Badge kind={kind} entryId={entry.activationId} t={t} />
      </div>
      <p className="mt-1 text-body text-ink-2">{entry.summary}</p>
      <LabeledLine label={t(`${OVERVIEW}.enforcementLabel`)}>{renderEnforcementSentence(entry.enforcement, t)}</LabeledLine>
      <ImpactBlock entry={entry} t={t} />
      <OutcomeLine entry={entry} t={t} />
      {running.state !== "running" && (
        <div className="mt-2 text-caption" role="status" data-testid={`rule-overview-attention-${entry.activationId}`}>
          <LabeledLine label={t(`${OVERVIEW}.reasonLabel`)}>
            {reasonRef !== null ? t(reasonRef.key, { ...reasonRef.params }) : t(`${OVERVIEW}.unknownReason`, { reason: running.reason })}
          </LabeledLine>
          <LabeledLine label={t(`${OVERVIEW}.nextActionLabel`)}>
            {t(running.state === "not_running" ? `${OVERVIEW}.nextAction.notRunning` : `${OVERVIEW}.nextAction.unknown`)}
          </LabeledLine>
        </div>
      )}
      <Moments entry={entry} t={t} language={language} />
      {running.state === 'running' && <RuleEvents key={entry.activationId} activationId={entry.activationId} mode={entry.mode} />}
      <details className="mt-3 text-caption text-ink-3" data-testid={`rule-overview-technical-${entry.activationId}`}>
        <summary className="cursor-pointer">{t(`${OVERVIEW}.technical.summary`)}</summary>
        <p className="mt-1 font-mono break-all">{t(`${OVERVIEW}.technical.ruleId`, { id: entry.ruleId })}</p>
        <p className="font-mono break-all">{entry.ruleLineageId}</p>
        <p className="font-mono break-all">{entry.activationId}</p>
        {running.state !== "running" && <p className="font-mono break-all">{running.reason}</p>}
      </details>
    </article>
  );
}

/** A loader fault: the gate does not evaluate this activation, so no rule title or counts exist. */
function NotRunningItemCard({ item, id, t }: { item: UiUnavailableItem; id: string; t: TranslateFn }) {
  const reasonRef = notRunningReasonRef(item.reason);
  return (
    <article className="border border-amber/30 border-l-[3px] border-l-amber bg-panel rounded-[8px] p-5" data-testid={`rule-overview-card-${id}`}>
      <div className="flex items-start justify-between gap-3">
        <h3 className="font-medium text-ink">{t(`${OVERVIEW}.notRunningTitle`)}</h3>
        <Badge kind="not_running" entryId={id} t={t} />
      </div>
      <div className="mt-2 text-caption" role="status" data-testid={`rule-overview-attention-${id}`}>
        <LabeledLine label={t(`${OVERVIEW}.reasonLabel`)}>{t(reasonRef.key, { ...reasonRef.params })}</LabeledLine>
        <LabeledLine label={t(`${OVERVIEW}.nextActionLabel`)}>{t(`${OVERVIEW}.nextAction.notRunning`)}</LabeledLine>
      </div>
      <details className="mt-3 text-caption text-ink-3" data-testid={`rule-overview-technical-${id}`}>
        <summary className="cursor-pointer">{t(`${OVERVIEW}.technical.summary`)}</summary>
        <p className="mt-1 font-mono break-all">{item.activationId ?? item.area}</p>
        <p className="font-mono break-all">{item.reason}</p>
        <p className="font-mono break-all">{item.nextAction}</p>
      </details>
    </article>
  );
}

export type DecisionBasisPrincipleStatus =
  | "active_in_workspace"
  | "inactive_in_workspace"
  | "unknown_id"
  | "unavailable";

export interface DecisionBasisPrincipleSummaryView {
  readonly principleId: string;
  readonly displayLabel: string;
  readonly title: string | null;
  readonly status: DecisionBasisPrincipleStatus;
  readonly citationCount: number;
  readonly overrideCount: number;
}

export interface DecisionBasisSummaryView {
  readonly windowDays: number;
  readonly windowSince: string;
  readonly totalDeclarations: number;
  readonly checkableCount: number;
  readonly consistentCount: number;
  readonly mismatchCount: number;
  readonly tensionCount: number;
  readonly consistentRate: number | null;
  /** Sessions in the window whose declarations could not be read; their declarations are not counted. */
  readonly unreadableSessionCount: number;
  readonly byPrinciple: readonly DecisionBasisPrincipleSummaryView[];
}

const DECISION_BASIS_SUMMARY = "pages.rulePolicy.decisionBasisSummary";

export function DecisionBasisSummaryLine({ summary, t }: { summary: DecisionBasisSummaryView | null; t: TranslateFn }) {
  if (summary === null) {
    return (
      <div className="mb-4 rounded-[6px] border border-line bg-surface/60 px-3.5 py-2.5 text-caption text-ink-3" data-testid="decision-basis-summary-unavailable">
        <span>{t(`${DECISION_BASIS_SUMMARY}.unavailable`)}</span>
      </div>
    );
  }
  if (summary.totalDeclarations === 0 && summary.unreadableSessionCount === 0) {
    return (
      <div className="mb-4 rounded-[6px] border border-line bg-surface/60 px-3.5 py-2.5 text-caption text-ink-2" data-testid="decision-basis-summary-empty">
        <p>{t(`${DECISION_BASIS_SUMMARY}.empty`)}</p>
        <p className="mt-0.5 text-ink-3">{t(`${DECISION_BASIS_SUMMARY}.scopeNote`)}</p>
      </div>
    );
  }
  if (summary.totalDeclarations === 0) {
    // A session in the window could not be read, so "no declarations" cannot be claimed.
    return (
      <div className="mb-4 rounded-[6px] border border-line bg-surface/60 px-3.5 py-2.5 text-caption text-ink-2" data-testid="decision-basis-summary-incomplete">
        <p>{t(`${DECISION_BASIS_SUMMARY}.unreadableSessions`, { count: summary.unreadableSessionCount })}</p>
        <p className="mt-0.5 text-ink-3">{t(`${DECISION_BASIS_SUMMARY}.scopeNote`)}</p>
      </div>
    );
  }
  const rateText = summary.consistentRate === null
    ? t(`${DECISION_BASIS_SUMMARY}.noCheckable`)
    : t(`${DECISION_BASIS_SUMMARY}.consistencyRate`, {
        rate: `${Math.round(summary.consistentRate * 100)}%`,
        consistent: summary.consistentCount,
        checkable: summary.checkableCount,
      });
  return (
    <div className="mb-4 rounded-[6px] border border-line bg-panel px-4 py-3 text-caption" data-testid="decision-basis-summary">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="font-medium text-ink">{t(`${DECISION_BASIS_SUMMARY}.title`)}</span>
        <span className="text-ink-3">{t(`${DECISION_BASIS_SUMMARY}.scopeNote`)}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-ink-2 tabular-nums">
        <span>{t(`${DECISION_BASIS_SUMMARY}.declarations`, { count: summary.totalDeclarations })}</span>
        <span>·</span>
        <span>{rateText}</span>
        {summary.mismatchCount > 0 && (
          <>
            <span>·</span>
            <span className="text-danger">{t(`${DECISION_BASIS_SUMMARY}.mismatchCount`, { count: summary.mismatchCount })}</span>
          </>
        )}
        {summary.tensionCount > 0 && (
          <>
            <span>·</span>
            <span className="text-amber">{t(`${DECISION_BASIS_SUMMARY}.tensionCount`, { count: summary.tensionCount })}</span>
          </>
        )}
      </div>
      {summary.unreadableSessionCount > 0 && (
        <p className="mt-1.5 text-amber" data-testid="decision-basis-summary-unreadable-sessions">
          {t(`${DECISION_BASIS_SUMMARY}.unreadableSessions`, { count: summary.unreadableSessionCount })}
        </p>
      )}
      {summary.byPrinciple.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="decision-basis-summary-principles">
          <span className="text-ink-3">{t(`${DECISION_BASIS_SUMMARY}.topPrinciples`)}:</span>
          {summary.byPrinciple.slice(0, 5).map((item) => (
            <span key={item.principleId} className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2 py-0.5 text-ink-2">
              {item.overrideCount > 0
                ? t(`${DECISION_BASIS_SUMMARY}.principleStatWithOverride`, {
                    label: item.displayLabel,
                    citations: item.citationCount,
                    overrides: item.overrideCount,
                  })
                : t(`${DECISION_BASIS_SUMMARY}.principleStat`, {
                    label: item.displayLabel,
                    citations: item.citationCount,
                  })}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function RuleOverview({ decisionBasisSummary }: { decisionBasisSummary?: DecisionBasisSummaryView | null } = {}) {
  const { t: translate, i18n } = useTranslation();
  const t: TranslateFn = (key, params) => translate(key, params);
  const location = useLocation();
  const rootRef = useRef<HTMLElement | null>(null);
  const requestId = useRef(0);
  const [state, setState] = useState<OverviewState>({ status: "loading" });

  const load = useCallback(async () => {
    const current = ++requestId.current;
    setState({ status: "loading" });
    let next: OverviewState;
    try {
      const result = await fetchRuleActivitySummary();
      if (!result.success) {
        next = { status: "error", reason: result.error };
      } else {
        const summary = parseRuleActivitySummary(result.data);
        // A wrong-shaped response is a failed read, never "no rules" (rc-9).
        next = summary === null
          ? { status: "error", reason: "unexpected_rule_activity_shape" }
          : { status: "ready", summary };
      }
    } catch (error: unknown) {
      next = { status: "error", reason: error instanceof Error ? error.message : String(error) };
    }
    if (current === requestId.current) setState(next);
  }, []);

  useEffect(() => {
    void load();
    return () => { requestId.current += 1; };
  }, [load]);

  useEffect(() => {
    if (state.status !== "ready" || location.hash !== `#${ANCHOR_ID}`) return;
    const element = rootRef.current;
    if (element !== null && typeof element.scrollIntoView === "function") element.scrollIntoView({ block: "start" });
  }, [state.status, location.hash]);

  const body = (() => {
    if (state.status === "loading") {
      return <p className="mt-2 text-body text-ink-3" data-testid="rule-overview-loading">{t(`${OVERVIEW}.loading`)}</p>;
    }
    if (state.status === "error") {
      return (
        <div data-testid="rule-overview-error">
          <p className="mt-2 text-body text-danger">{t(`${OVERVIEW}.error`, { reason: state.reason })}</p>
          <Button className="mt-3" variant="outline" onClick={() => void load()}>{t("common.retry")}</Button>
        </div>
      );
    }
    const { entries, unavailable } = state.summary;
    if (entries.length === 0 && unavailable.length === 0) {
      return <p className="mt-2 text-body text-ink-2" data-testid="rule-overview-empty">{t(`${OVERVIEW}.empty`)}</p>;
    }
    const notRunningItems = unavailable.filter((item) => item.notRunning === true);
    const quietItems = unavailable.filter((item) => item.notRunning !== true && item.malformed !== true);
    const hasUnreadable = unavailable.some((item) => item.malformed === true);
    const language = i18n.language;
    return (
      <>
        <p className="mb-3 text-caption text-ink-3" data-testid="rule-overview-data-time">
          {t(`${OVERVIEW}.dataTime`, {
            time: formatMomentTime(state.summary.generatedAt, language),
            since: state.summary.windowSince === null ? "—" : formatMomentTime(state.summary.windowSince, language),
          })}
        </p>
        <div className="space-y-3">
          {entries.map((entry) => <EntryCard key={entry.activationId} entry={entry} t={t} language={language} />)}
          {notRunningItems.map((item, index) => {
            const id = item.activationId ?? `item-${index}`;
            return <NotRunningItemCard key={id} item={item} id={id} t={t} />;
          })}
        </div>
        {quietItems.length > 0 && (
          <ul className="mt-3 space-y-1 text-caption text-ink-3" data-testid="rule-overview-unavailable">
            {quietItems.map((item, index) => (
              <li key={`${item.area}-${index}`}>{t("pages.rulePolicy.areaUnavailable", { area: item.area, reason: item.reason })}</li>
            ))}
          </ul>
        )}
        {hasUnreadable && (
          <p className="mt-3 text-caption text-amber" role="status" data-testid="rule-overview-unreadable">{t(`${OVERVIEW}.unreadableItems`)}</p>
        )}
      </>
    );
  })();

  return (
    <section id={ANCHOR_ID} ref={rootRef} className="mt-8" aria-labelledby="rule-overview-title" data-testid="rule-overview">
      <SectionTitle id="rule-overview-title">{t(`${OVERVIEW}.title`)}</SectionTitle>
      {decisionBasisSummary !== undefined && <DecisionBasisSummaryLine summary={decisionBasisSummary} t={t} />}
      {body}
    </section>
  );
}
