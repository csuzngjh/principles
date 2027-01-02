/**
 * IngestionStatusPage — read-only three-host conversation-ingestion health
 * (PRI-1171 ticket ⑦; SPEC v0.2 §6, G6 red line: STATUS, never trajectory
 * browsing). The page renders the CLI authority's section verbatim (validated
 * client-side for the fields it shows); every degraded field carries its
 * reason + nextAction inline (rc-9), and "unable to determine" is never
 * rendered as healthy.
 *
 * Presentation (UI/UX plan §4.1/§4.3): the CLI's stable reason codes and
 * operator-pitched prose are localized through ingestion-presentation.ts;
 * raw values survive only inside TechnicalDetails disclosures, never in the
 * reading path. Space: the shell uses the shared `dashboard` width tier
 * (`<PageShell width="dashboard">` — the same large-viewport step the
 * principle library takes) and the two monitored host cards reflow
 * side by side — extra room becomes more columns, never a longer line.
 */
import React, { useState, useEffect, useCallback } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { Button } from "../../components/ui/button.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { RefreshCw, CircleDashed } from "lucide-react";
import { fetchIngestionHealth, patchFeatureFlag } from "../../api.js";
import { PainFlowStatusPanel } from "./PainFlowStatusPanel.js";
import { PrincipleUsagePanel } from "./PrincipleUsagePanel.js";
import { DatasetHealth } from './DatasetHealth.js';
import { HostChainPanel } from "./HostChainPanel.js";
import { StatusChip, SummaryLine } from "./ingestion-parts.js";
import { IngestionAcrossWorkspaces } from "./IngestionAcrossWorkspaces.js";
import { RequiresTarget } from "../../components/scope/requires-target.js";
import { useShellScope } from "../../utils/scope-read.js";
import { formatDate } from "../../utils/format-date.js";
import { useConsoleTargetState } from "../../utils/console-target-store.js";
import type {
  IngestionHealthResultData,
  IngestionMonitoredHostData,
  IngestionNotWiredHostData,
} from "../../utils/validators.js";
import {
  presentConsentNextAction,
  presentDegradedSection,
  presentIngestionNextAction,
  presentIngestionReason,
  presentNotWired,
  shortIdentifier,
  type PresentedText,
  type TranslateFn,
} from "./ingestion-presentation.js";

type HostRow = IngestionMonitoredHostData | IngestionNotWiredHostData;
type HostKey = "codex" | "workbuddy" | "openclaw";

/** One amber reading-path line: localized sentence, raw kept for the fold. */
function AttentionLine({ label, presented }: { label: string; presented: PresentedText }) {
  return (
    <p className="text-sm text-amber">
      {label}: {presented.text}
    </p>
  );
}

/**
 * Timestamps keep time-of-day: the report/refresh cycle runs within a single
 * day, so a date-only format would make a stale morning report indistinguishable
 * from a fresh one (review finding — the pre-localization ISO strings carried
 * the full time, this must not degrade).
 */
const TIMESTAMP_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

function MonitoredHostCard({ host, row, onChanged }: { host: HostKey; row: IngestionMonitoredHostData; onChanged?: () => Promise<void> }) {
  const { t, i18n } = useTranslation();
  const formatTime = (iso: string) => formatDate(iso, i18n.language, TIMESTAMP_FORMAT);
  // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.2 / M1: 对话记录已开启、实时
  // 纠正识别已关闭 — offer the ONE enable, for THIS workspace's WorkBuddy
  // alone. The server refuses it while host.workbuddy is off, and the write
  // never touches any pause state.
  const [enabling, setEnabling] = useState(false);
  // The write already sent — a ref, because a double click outruns the re-render (§9.1).
  const enablingRef = React.useRef(false);
  const [enableError, setEnableError] = useState<string | null>(null);
  const canEnableLiveKeyword = host === 'workbuddy'
    && row.hostFlag.state === 'ENABLED'
    && row.ingestionFlag.state === 'ENABLED'
    && row.consent.state === 'granted'
    && row.liveKeywordFlag?.state === 'DISABLED';
  const enableLiveKeyword = async (): Promise<void> => {
    // Two clicks of one instant are one command (§9.1).
    if (enablingRef.current) return;
    enablingRef.current = true;
    setEnabling(true);
    setEnableError(null);
    try {
      const response = await patchFeatureFlag('workbuddy_live_keyword_pain', true);
      if (response.success) await onChanged?.();
      else setEnableError(response.nextAction ?? response.error);
    } catch (error) {
      setEnableError(error instanceof Error ? error.message : 'unknown_error');
    } finally {
      enablingRef.current = false;
      setEnabling(false);
    }
  };
  const checkpoints = 'reason' in row.checkpoints ? null : row.checkpoints;
  const checkpointsDegraded = 'reason' in row.checkpoints ? row.checkpoints : null;
  const liveOnly = 'reason' in row.liveOnly ? null : row.liveOnly;
  const liveOnlyDegraded = 'reason' in row.liveOnly ? row.liveOnly : null;
  // rc-9: an UNKNOWN flag must carry the loader's diagnostic, not be a bare state.
  const unknownFlags = [row.hostFlag, row.ingestionFlag, ...(row.liveKeywordFlag ? [row.liveKeywordFlag] : [])].filter((flag) => flag.state === 'UNKNOWN');
  const shownSessions = checkpoints?.sessions.slice(0, 3) ?? [];
  const shownLiveOnly = liveOnly?.sessions.slice(0, 3) ?? [];

  // Localized reading-path facts; raw text collected for the technical fold.
  const consentReason = row.consent.reason !== undefined
    ? presentIngestionReason(row.consent.reason, t as TranslateFn)
    : null;
  const consentNextAction = presentConsentNextAction(row.consent.state, row.consent.nextAction, t as TranslateFn);
  const checkpointsPresented = checkpointsDegraded !== null
    ? presentDegradedSection(checkpointsDegraded, t as TranslateFn)
    : null;
  const liveOnlyPresented = liveOnlyDegraded !== null
    ? presentDegradedSection(liveOnlyDegraded, t as TranslateFn)
    : null;
  const lagReason = checkpoints?.lagUndetectable
    ? presentIngestionReason(checkpoints.lagUndetectableReason ?? 'lag_undeterminable', t as TranslateFn)
    : null;
  // Degradation reasons keep their full PresentedText: the localized sentence
  // goes on the reading path, the raw (e.g. transcript_read_failed:EACCES: …)
  // MUST reach the technical fold or the concrete error detail is lost (rc-9).
  const lastDegradationPresented = checkpoints?.lastDegradation != null
    ? presentIngestionReason(checkpoints.lastDegradation.reason, t as TranslateFn)
    : null;
  const sessionRows = shownSessions.map((session) => ({
    session,
    degradation: session.lastDegradationReason !== null
      ? presentIngestionReason(session.lastDegradationReason, t as TranslateFn)
      : null,
  }));

  const technical: { label: string; value: string }[] = [];
  for (const g of checkpoints?.warningWindow?.groups ?? []) {
    technical.push({ label:t('pages.ingestionStatus.warningWindow'), value:`${g.session} · ${g.reason}` });
  }
  if (host === 'workbuddy' && row.liveKeywordFlag !== undefined) {
    technical.push({ label: t('pages.painPerception.dim.liveKeyword'), value: row.liveKeywordFlag.source });
  }
  for (const flag of unknownFlags) {
    if (flag.reason !== undefined) technical.push({ label: t('pages.ingestionStatus.flagDiagnostics'), value: flag.reason });
    if (flag.nextAction !== undefined) technical.push({ label: t('pages.ingestionStatus.nextAction'), value: flag.nextAction });
  }
  if (consentReason?.technical) technical.push({ label: t('pages.ingestionStatus.reason'), value: consentReason.technical });
  if (consentNextAction?.technical) technical.push({ label: t('pages.ingestionStatus.nextAction'), value: consentNextAction.technical });
  if (lagReason?.technical) technical.push({ label: t('pages.ingestionStatus.lagUndetectableReason'), value: lagReason.technical });
  if (lastDegradationPresented?.technical) technical.push({ label: t('pages.ingestionStatus.lastDegradation'), value: lastDegradationPresented.technical });
  if (checkpointsPresented !== null) {
    if (checkpointsPresented.reason.technical) technical.push({ label: t('pages.ingestionStatus.checkpoints'), value: checkpointsPresented.reason.technical });
    if (checkpointsPresented.nextAction.technical) technical.push({ label: t('pages.ingestionStatus.nextAction'), value: checkpointsPresented.nextAction.technical });
  }
  if (liveOnlyPresented !== null) {
    if (liveOnlyPresented.reason.technical) technical.push({ label: t('pages.ingestionStatus.liveOnly'), value: liveOnlyPresented.reason.technical });
    if (liveOnlyPresented.nextAction.technical) technical.push({ label: t('pages.ingestionStatus.nextAction'), value: liveOnlyPresented.nextAction.technical });
  }
  for (const sessionRow of sessionRows) {
    technical.push({ label: t('pages.ingestionStatus.sessionDetail'), value: sessionRow.session.rolloutIdentity });
    // Attach the session identity: the fold row must answer WHICH session hit
    // the concrete degradation, not only that one did.
    if (sessionRow.degradation?.technical) {
      technical.push({
        label: t('pages.ingestionStatus.lastDegradation'),
        value: `${sessionRow.session.rolloutIdentity} · ${sessionRow.degradation.technical}`,
      });
    }
  }

  return (
    <div className="rounded-lg border border-line-2 p-4 space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="font-medium text-ink-1">{t(`pages.ingestionStatus.host.${host}`)}</h3>
        <div className="flex items-center gap-2">
          {canEnableLiveKeyword && (
            <Button variant="outline" size="sm" disabled={enabling} onClick={() => { void enableLiveKeyword(); }}
              title={t('pages.ingestionStatus.enableLiveRecognitionHint')}
              data-testid="ingestion-workbuddy-enable-live">
              {enabling ? t('common.loading') : t('pages.ingestionStatus.enableLiveRecognition')}
            </Button>
          )}
          <StatusChip state={row.ingestionFlag.state} />
        </div>
      </div>
      {enableError !== null && (
        <p className="text-sm text-amber" data-testid="ingestion-workbuddy-enable-error">
          {t('pages.ingestionStatus.enableLiveRecognitionFailed', { reason: enableError })}
        </p>
      )}
      <SummaryLine label={t('pages.ingestionStatus.hostFlag')} value={t(`pages.ingestionStatus.flag.${row.hostFlag.state}`)} />
      {host === 'workbuddy' && (
        <SummaryLine label={t('pages.painPerception.dim.liveKeyword')}
          value={t(`pages.ingestionStatus.flag.${row.liveKeywordFlag?.state ?? 'UNKNOWN'}`)} />
      )}
      <SummaryLine label={t('pages.ingestionStatus.consent')} value={t(`pages.ingestionStatus.consentState.${row.consent.state}`, { defaultValue: row.consent.state })} />
      {unknownFlags.map((flag, index) => (
        <div key={`flag-diagnostic-${index}`} className="text-sm text-amber space-y-1">
          {flag.reason !== undefined && (
            <AttentionLine label={t('pages.ingestionStatus.flagDiagnostics')} presented={presentIngestionReason(flag.reason, t as TranslateFn)} />
          )}
          {flag.nextAction !== undefined && (
            <AttentionLine label={t('pages.ingestionStatus.nextAction')} presented={presentIngestionNextAction(flag.nextAction, t as TranslateFn)} />
          )}
        </div>
      ))}
      {checkpoints !== null ? (
        <>
          <SummaryLine
            label={t('pages.ingestionStatus.checkpoints')}
            value={t('pages.ingestionStatus.checkpointSummary', {
              defaultValue: '{{total}} sessions · offset {{offset}} · lag {{lag}}',
              total: String(checkpoints.total),
              offset: checkpoints.checkpointOffset === null ? '—' : String(checkpoints.checkpointOffset),
              // "undetectable" is a DIFFERENT fact from "no lag" — never render
              // a null lag as a neutral dash (rc-9, PR #2563 review).
              lag: checkpoints.lagBytes === null
                ? (checkpoints.lagUndetectable ? t('pages.ingestionStatus.lagUndetectable') : '—')
                : String(checkpoints.lagBytes),
            })}
          />
          {checkpoints.lagUndetectable && lagReason !== null && (
            <>
              <AttentionLine label={t('pages.ingestionStatus.lagUndetectableReason')} presented={lagReason} />
              <AttentionLine
                label={t('pages.ingestionStatus.nextAction')}
                presented={{ text: t('pages.ingestionStatus.lagUndetectableHint'), technical: null }}
              />
            </>
          )}
          <SummaryLine label={t('pages.ingestionStatus.lastSuccess')} value={checkpoints.lastSuccessAt === null ? '—' : formatTime(checkpoints.lastSuccessAt)} />
          {host === 'codex' && checkpoints.warningWindow?.initialIngests !== undefined && checkpoints.warningWindow.initialIngests > 0 && (
            <SummaryLine label={t('pages.ingestionStatus.initialIngests')}
              value={t(checkpoints.warningWindow.partial ? 'pages.ingestionStatus.initialIngestsPartial' : 'pages.ingestionStatus.initialIngestsCount',
                {count:String(checkpoints.warningWindow.initialIngests)})} />
          )}
          {checkpoints.warningWindow && (checkpoints.warningWindow.groups.length > 0 || checkpoints.warningWindow.advancedGroups > 0 || checkpoints.warningWindow.partial) && (
            <>
              <SummaryLine label={t('pages.ingestionStatus.warningWindow')} value={t('pages.ingestionStatus.warningAdvanced', {count:String(checkpoints.warningWindow.advancedGroups)})} />
              {checkpoints.warningWindow.partial && <p>{t('pages.ingestionStatus.warningPartial')}</p>}
              {checkpoints.warningWindow.groups.map(g => <SummaryLine key={`${g.session}:${g.checkpoint}:${g.reason}`}
                label={`${shortIdentifier(g.session)} · ${presentIngestionReason(g.reason, t as TranslateFn).text}`}
                value={t('pages.ingestionStatus.warningRange', {offset:String(g.checkpoint ?? '—'),count:String(g.count),first:formatTime(g.firstAt),last:formatTime(g.lastAt)})} />)}
            </>
          )}
          {checkpoints.lastDegradation !== null && lastDegradationPresented !== null && (
            <AttentionLine label={t('pages.ingestionStatus.lastDegradation')} presented={lastDegradationPresented} />
          )}
          {checkpoints.incompleteTailCount > 0 && (
            <SummaryLine label={t('pages.ingestionStatus.incompleteTail')} value={String(checkpoints.incompleteTailCount)} />
          )}
          {sessionRows.length > 0 && (
            <div className="text-sm">
              <span className="text-ink-3 block">{t('pages.ingestionStatus.sessionDetail')}</span>
              {sessionRows.map(({ session, degradation }) => (
                <div key={session.rolloutIdentity} className="text-ink-2">
                  <span className="break-all" title={session.rolloutIdentity}>{shortIdentifier(session.rolloutIdentity)}</span>
                  <span className="block">
                    {t('pages.ingestionStatus.sessionLag', {
                      offset: String(session.byteOffset),
                      lag: session.lagBytes === null ? '—' : String(session.lagBytes),
                    })}
                    {session.incompleteTail ? ` · ${t('pages.ingestionStatus.incompleteTail')}` : ''}
                    {degradation !== null ? ` · ${degradation.text}` : ''}
                  </span>
                </div>
              ))}
              {checkpoints.total > sessionRows.length && (
                <span className="text-ink-3">
                  {t('pages.ingestionStatus.moreSessions', { count: String(checkpoints.total - sessionRows.length) })}
                </span>
              )}
            </div>
          )}
        </>
      ) : (
        checkpointsPresented !== null && (
          <>
            <SummaryLine
              label={t('pages.ingestionStatus.checkpoints')}
              value={`${t('pages.ingestionStatus.degraded')} — ${checkpointsPresented.reason.text}`}
            />
            <AttentionLine label={t('pages.ingestionStatus.nextAction')} presented={checkpointsPresented.nextAction} />
          </>
        )
      )}
      {liveOnly !== null ? (
        <>
          <SummaryLine
            label={t('pages.ingestionStatus.liveOnly')}
            value={t('pages.ingestionStatus.liveOnlySummary', {
              defaultValue: '{{count}} sessions{{suffix}}',
              count: String(liveOnly.sessions.length),
              suffix: liveOnly.truncated ? '+' : '',
            })}
          />
          {shownLiveOnly.length > 0 && (
            <div className="text-sm">
              {shownLiveOnly.map((session) => (
                <div key={session.rolloutIdentity} className="text-ink-2 break-all" title={session.rolloutIdentity}>
                  {shortIdentifier(session.rolloutIdentity)} · {formatTime(session.lastObservedAt)} · {session.observationCount}
                </div>
              ))}
              {liveOnly.sessions.length > shownLiveOnly.length && (
                <span className="text-ink-3">
                  {t('pages.ingestionStatus.moreSessions', { count: String(liveOnly.sessions.length - shownLiveOnly.length) })}
                </span>
              )}
              {liveOnly.truncated && (
                <span className="text-ink-3 block">{t('pages.ingestionStatus.beyondStoreLimit')}</span>
              )}
            </div>
          )}
        </>
      ) : (
        liveOnlyPresented !== null && (
          <>
            <SummaryLine
              label={t('pages.ingestionStatus.liveOnly')}
              value={`${t('pages.ingestionStatus.degraded')} — ${liveOnlyPresented.reason.text}`}
            />
            <AttentionLine label={t('pages.ingestionStatus.nextAction')} presented={liveOnlyPresented.nextAction} />
          </>
        )
      )}
      {consentReason !== null && <AttentionLine label={t('pages.ingestionStatus.reason')} presented={consentReason} />}
      {consentNextAction !== null && <AttentionLine label={t('pages.ingestionStatus.nextAction')} presented={consentNextAction} />}
      <HostChainPanel host={host} />
      {technical.length > 0 && (
        <TechnicalDetails testId={`ingestion-technical-${host}`}>
          {technical.map((entry, index) => (
            <TechnicalRow key={`tech-${index}`} label={entry.label} value={entry.value} />
          ))}
        </TechnicalDetails>
      )}
    </div>
  );
}

function NotWiredHostCard({ host, row }: { host: HostKey; row: IngestionNotWiredHostData }) {
  const { t } = useTranslation();
  const presented = presentNotWired(t as TranslateFn, row);
  return (
    <div className="rounded-lg border border-dashed border-line-2 p-4 space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="font-medium text-ink-1">{t(`pages.ingestionStatus.host.${host}`)}</h3>
        <span className="inline-flex items-center gap-1 text-sm text-ink-3">
          <CircleDashed size={14} aria-hidden />
          {t('pages.ingestionStatus.notWired')}
        </span>
      </div>
      <p className="text-sm text-ink-3">{presented.reason.text}</p>
      <p className="text-sm text-ink-2">{t('pages.ingestionStatus.nextAction')}: {presented.nextAction.text}</p>
      <HostChainPanel host={host} />
      <TechnicalDetails testId={`ingestion-technical-${host}`}>
        <TechnicalRow label={t('pages.ingestionStatus.reason')} value={presented.reason.technical ?? ''} />
        <TechnicalRow label={t('pages.ingestionStatus.nextAction')} value={presented.nextAction.technical ?? ''} />
      </TechnicalDetails>
    </div>
  );
}

/**
 * 「采集健康」 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1 / §3.2 / §4.2):
 * in the all-hosts scope it is the scope's overview — one card per workspace,
 * each that workspace's own three-host health. It is one workspace's own full
 * page when the shell views one workspace, or when a link names one
 * (`?workspaceRef=`): the page then views it, and its own unaddressed reads
 * reach it.
 */
export function IngestionStatusPage() {
  // The scope the SHELL is in: the workspace this page itself is viewing must
  // not turn it back into the overview, nor keep it in the one-workspace page.
  const shell = useShellScope();
  const named = new URLSearchParams(useLocation().search).get("workspaceRef");
  if (shell.kind === "all" && named === null) return <IngestionAcrossWorkspaces />;
  return (
    <RequiresTarget key={named ?? "selected"}>
      <BoundIngestion />
    </RequiresTarget>
  );
}

function BoundIngestion() {
  const { target, impliedTarget, hostKind, choiceRequested } = useConsoleTargetState();
  if (choiceRequested) return null;
  // A new verified target is a new page, including the data and controls
  // below. Never retain a previous workspace's recognition offer.
  const viewing = target ?? impliedTarget;
  const identity = viewing === null ? "single" : `${viewing.workspaceRef}:${viewing.bindingRevision}:${hostKind ?? ""}`;
  return <IngestionOfOneWorkspace key={identity} />;
}

function IngestionOfOneWorkspace() {
  const { t, i18n } = useTranslation();
  const [result, setResult] = useState<IngestionHealthResultData | null>(null);
  const [loading, setLoading] = useState(true);
  const mounted = React.useRef(false);
  const [perceptionRefresh, setPerceptionRefresh] = useState(0);

  // Refresh is FORCED (bypasses the server's 5-minute cache); the initial
  // mount uses the cache. Without this the Refresh button only re-rendered a
  // stale snapshot (PR #2563 review).
  const load = useCallback(async (forceRefresh = false) => {
    if (!mounted.current) return;
    setLoading(true);
    if (forceRefresh) setPerceptionRefresh(v => v + 1);
    const response = await fetchIngestionHealth(forceRefresh);
    if (!mounted.current) return;
    setResult(response.success ? response.data : null);
    setLoading(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const { target, impliedTarget, hostKind } = useConsoleTargetState();
  const viewing = target ?? impliedTarget;
  const hosts = (['codex', 'workbuddy', 'openclaw'] as const).filter(host => (viewing === null || viewing.hostKinds.includes(host)) && (target !== null || hostKind === null || hostKind === host));

  return (
    <PageShell width="dashboard">
      <div className="flex items-center justify-between">
        <div>
          <SectionTitle id="section-ingestion-status">{t('pages.ingestionStatus.title')}</SectionTitle>
          <p className="text-sm text-ink-3 mt-1">{t('pages.ingestionStatus.description')}</p>
          {result?.status === 'ok' && result.generatedAt !== undefined && (
            <p className="text-xs text-ink-3 mt-1">{t('pages.ingestionStatus.generatedAt')}: {formatDate(result.generatedAt, i18n.language, TIMESTAMP_FORMAT)}</p>
          )}
        </div>
        <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={loading} aria-label={t('pages.ingestionStatus.refresh')}>
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} aria-hidden />
        </Button>
      </div>
      <div className="my-4">
        <DatasetHealth key={perceptionRefresh} />
        <PainFlowStatusPanel showFlowSummary refreshVersion={perceptionRefresh} />
      </div>
      {result?.status==='ok' && <div className="rounded-lg border border-ink-3/20 p-4 my-4 space-y-1 text-sm">
        <h3 className="font-medium">{t('pages.ingestionStatus.idleAudit.title')}</h3>
        {result.idleAudit?.readStatus==='ok' ? <>
          <p>{t('pages.ingestionStatus.idleAudit.judgments',{effective:result.idleAudit.effectiveJudgmentSessions,recorded:result.idleAudit.recordedOutcomes})}</p>
          {(result.idleAudit.reasons.no_active_principles ?? 0) > 0 && <p>{t('pages.ingestionStatus.idleAudit.noActive',{count:result.idleAudit.reasons.no_active_principles})}</p>}
          {result.idleAudit.legacyUnclassified > 0 && <p>{t('pages.ingestionStatus.idleAudit.legacyUnknown',{count:result.idleAudit.legacyUnclassified})}</p>}
          <TechnicalDetails testId="idle-audit-calls"><p>{t('pages.ingestionStatus.idleAudit.calls',{budget:result.idleAudit.budgetReservations,starts:result.idleAudit.observedAdapterStarts,wire:result.idleAudit.observedTransportAttempts,unknown:result.idleAudit.unknownTransportSessions})}</p></TechnicalDetails>
          <p>{t('pages.ingestionStatus.idleAudit.unconfirmed',{count:result.idleAudit.completionUnconfirmed})}</p>
          <p>{t('pages.ingestionStatus.idleAudit.last')}: {result.idleAudit.lastEffectiveJudgmentAt ? formatDate(result.idleAudit.lastEffectiveJudgmentAt,i18n.language,TIMESTAMP_FORMAT) : '—'}</p>
          {(result.idleAudit.reasons.injection_association_unproven ?? 0) > 0 && <p className="text-ink-2">
            {t('pages.ingestionStatus.idleAudit.associationUnproven', { count: result.idleAudit.reasons.injection_association_unproven })}
          </p>}
          {Object.keys(result.idleAudit.reasons).length>0 && <TechnicalDetails testId="idle-audit-reasons">
            {Object.entries(result.idleAudit.reasons).map(([reason,count])=><TechnicalRow key={reason} label={reason} value={String(count)} />)}
          </TechnicalDetails>}
        </>:<p>{t('pages.ingestionStatus.idleAudit.unavailable')}</p>}
      </div>}
      <div className="my-4">
        <PrincipleUsagePanel />
      </div>
      {loading && result === null ? (
        <PageLoading cardCount={3} label={t('common.loading')} />
      ) : result === null ? (
        <p className="text-sm text-ink-3">{t('pages.ingestionStatus.unreachable')}</p>
      ) : result.status === 'unknown' ? (
        <div className="rounded-lg border border-amber/40 bg-amber/5 p-4 space-y-2">
          <p className="text-sm text-amber">{presentIngestionReason(result.reason ?? '', t as TranslateFn).text}</p>
          <p className="text-sm text-ink-2">
            {t('pages.ingestionStatus.nextAction')}: {result.nextAction !== undefined ? presentIngestionNextAction(result.nextAction, t as TranslateFn).text : '—'}
          </p>
          {(result.reason !== undefined || result.nextAction !== undefined) && (
            <TechnicalDetails testId="ingestion-technical-collection">
              {result.reason !== undefined && <TechnicalRow label={t('pages.ingestionStatus.reason')} value={result.reason} />}
              {result.nextAction !== undefined && <TechnicalRow label={t('pages.ingestionStatus.nextAction')} value={result.nextAction} />}
            </TechnicalDetails>
          )}
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 mt-4">
          {hosts.map((host) => {
            const row = result.ingestion?.[host];
            if (row === undefined) return null;
            return row.status === 'monitored'
              ? <MonitoredHostCard key={`${host}:${perceptionRefresh}`} host={host} row={row} onChanged={async () => {
                if (!mounted.current) return;
                await load(true);
              }} />
              : <div key={`${host}:${perceptionRefresh}`} className="lg:col-span-2"><NotWiredHostCard host={host} row={row} /></div>;
          })}
        </div>
      )}
    </PageShell>
  );
}
