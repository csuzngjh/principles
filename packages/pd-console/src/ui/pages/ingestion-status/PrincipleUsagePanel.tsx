/**
 * PrincipleUsagePanel — per-host principle usage + collection breakpoints
 * (PRI-1371, Pain B2).
 *
 * Read-only rendering of GET /api/ingestion/principle-usage. Every section
 * carries an explicit state badge; `not_collected` (the host never produces
 * this fact) is amber and `not_found` (readable source, zero rows) is muted,
 * so "never sampled" cannot be mistaken for "nothing happened". Internal
 * traffic lives in a collapsed <details> and is never part of the headline
 * injection count. Injections and verifiable behavior are separate rows by
 * construction; the fixed note line says so on every render.
 */
import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SectionTitle } from "../../components/layout/section-title.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { CircleAlert, CircleCheck, CircleDashed, TriangleAlert } from "lucide-react";
import { fetchPrincipleUsage } from "../../api-principle-usage.js";
import { formatDate } from "../../utils/format-date.js";
import type {
  Breakpoint,
  HostUsageBlock,
  PrincipleUsageHostKind,
  PrincipleUsageView,
  SectionFact,
  SectionState,
} from "../../../shared/principle-usage-contract.js";

const HOSTS: readonly PrincipleUsageHostKind[] = ["openclaw", "codex", "workbuddy"];
const TIMESTAMP_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
};

function StateBadge({ state }: { state: SectionState }) {
  const { t } = useTranslation();
  const Icon = state === "observed" ? CircleCheck : state === "not_found" ? CircleDashed : TriangleAlert;
  const cls = state === "observed" ? "text-gov" : state === "not_collected" || state === "unreadable" ? "text-amber" : "text-ink-3";
  return (
    <span className={`inline-flex items-center gap-1 text-xs shrink-0 ${cls}`}>
      <Icon size={12} aria-hidden />
      {t(`pages.principleUsage.state.${state}`)}
    </span>
  );
}

function SectionRow({ label, fact, summary }: { label: string; fact: SectionFact<unknown>; summary: string | null }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm py-1">
      <span className="text-ink-3">{label}</span>
      <span className="flex items-baseline gap-2 min-w-0">
        {summary !== null && <span className="text-ink-1 text-right break-all">{summary}</span>}
        <StateBadge state={fact.state} />
      </span>
    </div>
  );
}

function TrafficRow({ label, bucket, t }: { label: string; bucket: { sessions: number; events: number }; t: (k: string, o?: Record<string, string>) => string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm py-0.5">
      <span className="text-ink-3">{label}</span>
      <span className="text-ink-1">{t("pages.principleUsage.traffic.summary", { events: String(bucket.events), sessions: String(bucket.sessions) })}</span>
    </div>
  );
}

function HostCard({ host, block }: { host: PrincipleUsageHostKind; block: HostUsageBlock }) {
  const { t, i18n } = useTranslation();
  const formatTime = (iso: string) => formatDate(iso, i18n.language, TIMESTAMP_FORMAT);
  const sections = block.sections;
  const technical: { label: string; value: string }[] = [];
  for (const [key, section] of Object.entries(sections)) {
    if (section.state !== "observed" && section.reasonCode !== undefined) {
      technical.push({ label: `${t(`pages.principleUsage.sections.${key}`)} · ${t("pages.principleUsage.reason")}`, value: section.reasonCode });
    }
    if (section.nextActionCode !== undefined) {
      technical.push({ label: `${t(`pages.principleUsage.sections.${key}`)} · ${t("pages.principleUsage.nextAction")}`, value: section.nextActionCode });
    }
  }
  if (block.authorization.reasonCode !== undefined) {
    technical.push({ label: t(block.authorization.state === "authorized" ? "pages.principleUsage.authorization.granted" : "pages.principleUsage.authorization.blocked"), value: block.authorization.reasonCode });
  }

  const turnSummary = (fact: SectionFact<{ at: string; trafficClass: string }>) =>
    fact.value !== null ? `${formatTime(fact.value.at)} · ${t(`pages.principleUsage.trafficClass.${fact.value.trafficClass}`)}` : null;
  const reasonLabel = (code: string) => t(`pages.principleUsage.confirmationFailures.byReason.${code}`, { defaultValue: code });

  return (
    <div className="rounded-lg border border-line-2 p-4 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-medium text-ink-1">{t(`pages.ingestionStatus.host.${host}`)}</h3>
        <span className={`inline-flex items-center gap-1 text-xs ${block.authorization.state === "authorized" ? "text-gov" : "text-amber"}`}>
          {block.authorization.state === "authorized" ? <CircleCheck size={12} aria-hidden /> : <CircleAlert size={12} aria-hidden />}
          {t(`pages.principleUsage.authorization.consentDecision.${block.authorization.consentDecision}`)}
        </span>
      </div>

      <div className="border-t border-line-2 pt-2 space-y-1">
        <SectionRow label={t("pages.principleUsage.sections.lastUserTurn")} fact={sections.lastUserTurn as SectionFact<unknown>} summary={turnSummary(sections.lastUserTurn)} />
        <SectionRow label={t("pages.principleUsage.sections.lastReply")} fact={sections.lastReply as SectionFact<unknown>} summary={turnSummary(sections.lastReply)} />
      </div>

      <div className="border-t border-line-2 pt-2">
        <p className="text-xs text-ink-3 mb-1">{t("pages.principleUsage.traffic.title")}</p>
        <TrafficRow label={t("pages.principleUsage.traffic.nonInternal")} bucket={block.traffic.nonInternal} t={t} />
        <details className="group">
          <summary className="flex items-baseline justify-between gap-3 text-sm py-0.5 cursor-pointer list-none">
            <span className="text-ink-3">{t("pages.principleUsage.traffic.internal")}</span>
            <span className="text-ink-1">{t("pages.principleUsage.traffic.summary", { events: String(block.traffic.internal.events), sessions: String(block.traffic.internal.sessions) })}</span>
          </summary>
          <p className="text-xs text-ink-3 pl-2">{t("pages.principleUsage.traffic.internal")}</p>
        </details>
        <TrafficRow label={t("pages.principleUsage.traffic.probe")} bucket={block.traffic.probe} t={t} />
        <TrafficRow label={t("pages.principleUsage.traffic.unknown")} bucket={block.traffic.unknown} t={t} />
      </div>

      <div className="border-t border-line-2 pt-2 space-y-1">
        <SectionRow
          label={t("pages.principleUsage.sections.checkpoints")}
          fact={sections.checkpoints as SectionFact<unknown>}
          summary={sections.checkpoints.value !== null ? t("pages.principleUsage.checkpoints.summary", { count: String(sections.checkpoints.value.count) }) : null}
        />
        <SectionRow
          label={t("pages.principleUsage.sections.confirmationFailures")}
          fact={sections.confirmationFailures as SectionFact<unknown>}
          summary={sections.confirmationFailures.value !== null
            ? t("pages.principleUsage.confirmationFailures.summary", { total: String(sections.confirmationFailures.value.total) })
              + (sections.confirmationFailures.value.byReason[0] !== undefined ? ` · ${reasonLabel(sections.confirmationFailures.value.byReason[0].reasonCode)}` : "")
            : null}
        />
        <SectionRow
          label={t("pages.principleUsage.sections.pain")}
          fact={sections.pain as SectionFact<unknown>}
          summary={sections.pain.value !== null ? String(sections.pain.value.count) : null}
        />
        <SectionRow
          label={t("pages.principleUsage.sections.approvals")}
          fact={sections.approvals as SectionFact<unknown>}
          summary={sections.approvals.value !== null
            ? t("pages.principleUsage.approvals.summary", { pending: String(sections.approvals.value.pending), decided: String(sections.approvals.value.decided) })
            : null}
        />
        <SectionRow
          label={t("pages.principleUsage.sections.injections")}
          fact={sections.injections as SectionFact<unknown>}
          summary={sections.injections.value !== null
            ? `${sections.injections.value.count} · ${t(`pages.principleUsage.injections.coverage.${sections.injections.value.coverage}`)}${sections.injections.value.truncated ? ` · ${t("pages.principleUsage.injections.truncated")}` : ""}`
            : null}
        />
        <SectionRow
          label={t("pages.principleUsage.sections.selfReports")}
          fact={sections.selfReports as SectionFact<unknown>}
          summary={sections.selfReports.value !== null ? String(sections.selfReports.value.count) : null}
        />
        <SectionRow
          label={t("pages.principleUsage.sections.verifiableBehavior")}
          fact={sections.verifiableBehavior as SectionFact<unknown>}
          summary={sections.verifiableBehavior.value !== null
            ? t("pages.principleUsage.verifiableBehavior.summary", {
              runtimeVerified: String(sections.verifiableBehavior.value.runtimeVerified),
              episodes: String(sections.verifiableBehavior.value.episodes),
              effects: String(sections.verifiableBehavior.value.effects),
              outcomes: String(sections.verifiableBehavior.value.outcomes),
            }) + (sections.verifiableBehavior.value.opportunitiesUnproven > 0
              ? ` · ${t("pages.principleUsage.verifiableBehavior.unprovenOpportunities", { count: String(sections.verifiableBehavior.value.opportunitiesUnproven) })}`
              : "")
            : null}
        />
      </div>

      {block.breakpoints.length > 0 && (
        <details className="border-t border-line-2 pt-2">
          <summary className="cursor-pointer text-sm text-amber list-none">
            {t("pages.principleUsage.breakpoints.title")}（{block.breakpoints.length}）
          </summary>
          <ul className="mt-1 space-y-1">
            {block.breakpoints.map((bp: Breakpoint) => (
              <li key={bp.id} className="text-sm text-ink-2">
                {t(`pages.principleUsage.breakpoints.${bp.reasonCode.split(":")[0]}`, { defaultValue: bp.reasonCode })}
              </li>
            ))}
          </ul>
        </details>
      )}

      {technical.length > 0 && (
        <TechnicalDetails testId={`principle-usage-technical-${host}`}>
          {technical.map((entry, index) => (
            <TechnicalRow key={`tech-${index}`} label={entry.label} value={entry.value} />
          ))}
        </TechnicalDetails>
      )}
    </div>
  );
}

export function PrincipleUsagePanel() {
  const { t } = useTranslation();
  const [view, setView] = useState<PrincipleUsageView | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    const response = await fetchPrincipleUsage();
    if (response.success && response.data !== null) {
      setView(response.data);
      setFailed(false);
    } else {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="space-y-3" aria-label={t("pages.principleUsage.title")}>
      <div>
        <SectionTitle id="section-principle-usage">{t("pages.principleUsage.title")}</SectionTitle>
        <p className="text-sm text-ink-3 mt-1">{t("pages.principleUsage.description")}</p>
        <p className="text-sm text-ink-2 mt-1">{t("pages.principleUsage.note.injectionIsNotBehaviorChange")}</p>
        {view?.degraded === true && (
          <p className="text-sm text-amber mt-1">{t("pages.principleUsage.degraded")}</p>
        )}
      </div>
      {failed ? (
        <p className="text-sm text-ink-3">{t("pages.principleUsage.unreachable")}</p>
      ) : view === null ? (
        <p className="text-sm text-ink-3">{t("pages.principleUsage.loading")}</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {HOSTS.map((host) => (
            <HostCard key={host} host={host} block={view.hosts[host]} />
          ))}
        </div>
      )}
    </section>
  );
}
