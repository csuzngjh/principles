/**
 * PainFlowStatusPanel — Three-host 6-dimensional honest Pain perception health,
 * separated Pause/Resume vs. Explicit Disclosure Consent vs. Revoke & Purge
 * controls, and collapsible 7-day deduplicated Pain Perception Flow Status
 * (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R3 / TD §2.4 & §3).
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleAlert,
  CircleDashed,
  ShieldCheck,
  ShieldOff,
  Pause,
  Play,
  RefreshCw,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge.js';
import { TechnicalDetails, TechnicalRow } from '../../components/ui/technical-details.js';
import { Button } from '../../components/ui/button.js';
import {
  fetchIngestionFlowStatus,
  patchPainPerceptionFlag,
  grantPainPerceptionConsent,
  revokePainPerceptionConsent,
  type IngestionFlowStatusData,
  type FlowMetricData,
  type PainPerceptionHostData,
  type PainInboxHostKind,
} from '../../api.js';
import { formatDate } from '../../utils/format-date.js';

interface PainFlowStatusPanelProps {
  readonly showFlowSummary?: boolean;
  /** A successful setting change on the same page refreshes this projection too. */
  readonly refreshVersion?: number;
}

const HOST_ORDER: readonly PainInboxHostKind[] = ['openclaw', 'codex', 'workbuddy'];

const INGESTION_FLAG_BY_HOST: Readonly<Record<PainInboxHostKind, string | null>> = {
  openclaw: null,
  codex: null,
  workbuddy: 'workbuddy_conversation_ingestion',
};

const DATE_OPTS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
};

/**
 * Owner-facing plain-language rendering of internal recovery codes
 * (PRI-1347 review item): internal state/reason identifiers are diagnostic
 * detail, not Owner vocabulary. Known codes map to i18n phrases; unknown
 * codes fall back to the raw string — hiding them would make a NEW state
 * invisible, which is the failure class this panel exists to prevent.
 */
function humanizeRecoveryCode(
  kind: 'state' | 'reason' | 'refusal',
  code: string,
  t: (key: string) => string,
): string {
  const key = kind === 'refusal'
    ? `pages.painPerception.refusals.reason.${code}`
    : `pages.painPerception.stuckPains.${kind}.${code}`;
  const translated = t(key);
  return translated === key ? code : translated;
}

function ConsentBadge({ decision }: { readonly decision: string }) {
  const { t } = useTranslation();
  if (decision === 'granted') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-gov">
        <CircleCheck size={14} aria-hidden />
        {t('pages.painPerception.consent.granted')}
      </span>
    );
  }
  if (decision === 'revoked') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-amber">
        <CircleAlert size={14} aria-hidden />
        {t('pages.painPerception.consent.revoked')}
      </span>
    );
  }
  if (decision === 'not_present') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-amber">
        <CircleDashed size={14} aria-hidden />
        {t('pages.painPerception.consent.not_present')}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs text-amber">
      <CircleAlert size={14} aria-hidden />
      {t('pages.painPerception.consent.unreadable')}
    </span>
  );
}

export function PainFlowStatusPanel({ showFlowSummary = true, refreshVersion = 0 }: PainFlowStatusPanelProps) {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<IngestionFlowStatusData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [flowExpanded, setFlowExpanded] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [disclosureHost, setDisclosureHost] = useState<PainInboxHostKind | null>(null);
  const [revokeHost, setRevokeHost] = useState<PainInboxHostKind | null>(null);
  const readGeneration = useRef(0);

  const load = useCallback(async () => {
    const generation = ++readGeneration.current;
    setLoading(true);
    setError(null);
    const res = await fetchIngestionFlowStatus();
    if (generation !== readGeneration.current) return;
    if (!res.success) {
      setError(res.error);
      setLoading(false);
      return;
    }
    setData(res.data);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
    return () => { readGeneration.current += 1; };
  }, [load, refreshVersion]);

  const handleToggleFlag = async (flagId: string, nextEnabled: boolean) => {
    setBusyKey(flagId);
    const res = await patchPainPerceptionFlag(flagId, nextEnabled);
    setBusyKey(null);
    if (!res.success) {
      toast.error(t('pages.painPerception.updateFailed'), { description: res.error });
      return;
    }
    toast.success(
      nextEnabled
        ? t('pages.painPerception.resumedSuccess')
        : t('pages.painPerception.pausedSuccess'),
    );
    await load();
  };

  const handleGrantConsent = async (host: PainInboxHostKind) => {
    setBusyKey(`grant:${host}`);
    const res = await grantPainPerceptionConsent(host);
    setBusyKey(null);
    if (!res.success) {
      toast.error(t('pages.painPerception.grantFailed'), { description: res.error });
      return;
    }
    setDisclosureHost(null);
    toast.success(t('pages.painPerception.grantSuccess', { host: t(`pages.painInbox.hosts.${host}`) }));
    await load();
  };

  const handleRevokeConsent = async (host: PainInboxHostKind) => {
    setBusyKey(`revoke:${host}`);
    const res = await revokePainPerceptionConsent(host);
    setBusyKey(null);
    if (!res.success) {
      toast.error(t('pages.painPerception.revokeFailed'), { description: res.error });
      return;
    }
    setRevokeHost(null);
    toast.success(t('pages.painPerception.revokeSuccess', { host: t(`pages.painInbox.hosts.${host}`) }));
    await load();
  };

  if (loading && !data) {
    return (
      <div className="p-4 bg-panel border border-line rounded-[var(--radius-md)] text-sm text-ink-3">
        {t('common.loading')}
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="p-4 bg-panel border border-line rounded-[var(--radius-md)] flex items-center justify-between gap-3">
        <span className="text-sm text-amber">{error}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  if (!data) return null;

  const { perception, metrics } = data;
  const globalAutoEnabled = perception.flags.automatic_pain_submission;
  // A metric shows its number, "nothing recorded" or "unreadable" (with the
  // readable part as a lower bound) — an unread value is never rendered as 0.
  const metricText = (metric: FlowMetricData): string => {
    if (metric.value !== null) return String(metric.value);
    if (metric.status === 'empty') return t('pages.painPerception.metric.empty');
    if (metric.knownLowerBound !== null) {
      return t('pages.painPerception.metric.partial', { count: metric.knownLowerBound });
    }
    return t('pages.painPerception.metric.unavailable');
  };
  const metricTitle = (metric: FlowMetricData): string | undefined => metric.reason ?? undefined;
  const queuePending = metrics.signalQueuePending;
  const queueAbandoned = metrics.signalQueueAbandonedLast7d;

  return (
    <section className="space-y-4">
      {/* Header & Global Automatic Pain Perception Pause/Resume */}
      <div className="p-4 bg-panel border border-line rounded-[var(--radius-md)] flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-ink">
              {t('pages.painPerception.title')}
            </h2>
            <Badge variant="outline">{perception.workspaceName}</Badge>
            <Badge variant={perception.llmConfigured ? 'secondary' : 'outline'}>
              {perception.llmConfigured
                ? t('pages.painPerception.llmReady')
                : t('pages.painPerception.llmMissing')}
            </Badge>
          </div>
          <p className="text-xs text-ink-3">
            {t('pages.painPerception.separationHint')}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={globalAutoEnabled ? 'outline' : 'default'}
            disabled={busyKey === 'automatic_pain_submission'}
            onClick={() => void handleToggleFlag('automatic_pain_submission', !globalAutoEnabled)}
          >
            {globalAutoEnabled ? (
              <>
                <Pause size={14} className="mr-1" />
                {t('pages.painPerception.pauseGlobal')}
              </>
            ) : (
              <>
                <Play size={14} className="mr-1" />
                {t('pages.painPerception.resumeGlobal')}
              </>
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </Button>
        </div>
      </div>

      {/* Stuck-pain witness (incident 2026-12-15): a pain admitted but not
          diagnosed beyond the threshold must never be invisible again. */}
      {data.stuckPains.length > 0 && (
        <div className="p-4 border border-amber/30 bg-amber/5 rounded-[var(--radius-md)] space-y-2" role="alert">
          <div className="flex items-center gap-2">
            <CircleAlert size={16} className="text-amber" aria-hidden />
            <h3 className="text-sm font-semibold text-ink">
              {t('pages.painPerception.stuckPains.title', { count: data.stuckPains.length })}
            </h3>
          </div>
          <p className="text-xs text-ink-3">{t('pages.painPerception.stuckPains.hint')}</p>
          <ul className="space-y-1">
            {data.stuckPains.map((item) => (
              <li key={item.taskId} className="text-xs text-ink flex flex-wrap gap-x-3 gap-y-1">
                <span className="font-mono">{item.painId}</span>
                <span className="text-ink-3">
                  {t('pages.painPerception.stuckPains.age', { minutes: item.ageMinutes })}
                </span>
                {item.recoveryState !== null && (
                  <span className="text-amber">
                    {humanizeRecoveryCode('state', item.recoveryState, t)}
                    {item.recoveryReasonCode !== null
                      ? ` — ${humanizeRecoveryCode('reason', item.recoveryReasonCode, t)}`
                      : ''}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Refused pain submissions (PRI-1347): a refused submission creates no
          task — without this surface the Owner could never know one was attempted. */}
      {data.submissionRefusals !== null && data.submissionRefusals.total > 0 && (
        <div className="p-4 bg-amber/5 border border-amber/30 rounded-[var(--radius-md)] space-y-2">
          <div className="flex items-center gap-2">
            <CircleAlert size={15} className="text-amber" aria-hidden />
            <h3 className="text-sm font-semibold text-ink">
              {t('pages.painPerception.refusals.title', { count: data.submissionRefusals.total })}
            </h3>
          </div>
          <p className="text-xs text-ink-3">{t('pages.painPerception.refusals.hint')}</p>
          <ul className="space-y-1">
            {data.submissionRefusals.recent.map((item, index) => (
              <li key={`${item.refusedAt}-${index}`} className="text-xs text-ink flex flex-wrap gap-x-3 gap-y-1">
                <span className="text-ink-3">{formatDate(item.refusedAt, i18n.language, DATE_OPTS)}</span>
                <span className="text-amber">
                  {item.refusalCode !== null
                    ? humanizeRecoveryCode('refusal', item.refusalCode, t)
                    : humanizeRecoveryCode('refusal', item.reasonCode, t)}
                </span>
                {item.painId !== null && <span className="font-mono text-ink-3">{item.painId}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Detection health strip (PRI-1347): the standing answer to "is the
          system still hearing me" — queue depth, abandonments, today's counts. */}
      {(data.signalHealth !== null
        || queuePending.value !== null || queueAbandoned.value !== null
        || queuePending.status === 'unavailable' || queueAbandoned.status === 'unavailable') && (
        <div className="p-3 bg-panel border border-line rounded-[var(--radius-md)] flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink-3">
          <span className="font-semibold text-ink">{t('pages.painPerception.detection.title')}</span>
          {queuePending.status === 'unavailable' ? (
            <span className="text-amber" title={metricTitle(queuePending)}>{t('pages.painPerception.detection.queueUnknown')}</span>
          ) : queuePending.value !== null && queuePending.value > 0 ? (
            <span className="text-amber">{t('pages.painPerception.detection.queuePending', { count: queuePending.value })}</span>
          ) : null}
          {queueAbandoned.status === 'unavailable' ? (
            <span className="text-amber" title={metricTitle(queueAbandoned)}>{t('pages.painPerception.detection.abandonedUnknown')}</span>
          ) : queueAbandoned.value !== null && queueAbandoned.value > 0 ? (
            <span className="text-amber">{t('pages.painPerception.detection.abandoned', { count: queueAbandoned.value })}</span>
          ) : null}
          {data.signalHealth !== null && (
            <span>
              {t('pages.painPerception.detection.todayStats', {
                invocations: data.signalHealth.stage2Invocations,
                confirmed: data.signalHealth.stage2Confirmed,
                skipped: data.signalHealth.stage2DiscoverySkipped,
              })}
            </span>
          )}
        </div>
      )}

      {/* 3-Host 6-Dimensional Honest Health Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {HOST_ORDER.map((hostKey) => {
          const host: PainPerceptionHostData = perception.hosts[hostKey];
          const ingestionFlag = INGESTION_FLAG_BY_HOST[hostKey];
          const canGrant = host.consentDecision === 'not_present' || host.consentDecision === 'revoked';
          const canRevoke = host.consentDecision === 'granted';

          return (
            <div
              key={hostKey}
              className="p-4 bg-panel border border-line rounded-[var(--radius-md)] flex flex-col justify-between gap-3"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-ink">
                    {t(`pages.painInbox.hosts.${hostKey}`)}
                  </h3>
                  <ConsentBadge decision={host.consentDecision} />
                </div>

                {/* 6 dimensions */}
                <dl className="grid grid-cols-2 gap-2 text-xs break-words">
                  <div>
                    <dt className="text-ink-3">{t('pages.painPerception.dim.hostSwitch')}</dt>
                    <dd className="text-ink font-medium">
                      {host.hostEnabled ? t('pages.painPerception.stateEnabled') : t('pages.painPerception.stateDisabled')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-3">{t('pages.painPerception.dim.ingestionSwitch')}</dt>
                    <dd className="text-ink font-medium">
                      {host.ingestionFlagEnabled ? t('pages.painPerception.stateEnabled') : t('pages.painPerception.stateDisabled')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-3">{t('pages.painPerception.dim.consentState')}</dt>
                    <dd className="text-ink font-medium" data-testid={`consent-state-${hostKey}`}>
                      {t(`pages.ingestionStatus.consentState.${host.consentState}`, { defaultValue: t('pages.painPerception.consentUnknown') })}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-3">{t('pages.painPerception.dim.llmStatus')}</dt>
                    <dd className="text-ink font-medium">
                      {perception.llmConfigured
                        ? t('pages.painPerception.llmReady')
                        : t('pages.painPerception.llmMissing')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-3">{t('pages.painPerception.dim.turns7d')}</dt>
                    <dd className="text-ink font-mono" title={metricTitle(metrics.userTurns[hostKey])}>
                      {metricText(metrics.userTurns[hostKey])}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-3">
                      {hostKey === 'workbuddy'
                        ? t('pages.painPerception.dim.liveKeyword')
                        : t('pages.painPerception.dim.decidedAt')}
                    </dt>
                    <dd className="text-ink font-mono">
                      {hostKey === 'workbuddy'
                        ? host.liveKeywordEnabled
                          ? t('pages.painPerception.stateEnabled')
                          : t('pages.painPerception.stateDisabled')
                        : host.consentDecidedAt
                          ? formatDate(host.consentDecidedAt, i18n.language, DATE_OPTS)
                          : '—'}
                    </dd>
                  </div>
                </dl>
                <TechnicalDetails testId={`consent-technical-${hostKey}`}>
                  <TechnicalRow label={t('pages.painPerception.dim.consentState')} value={host.consentState} />
                </TechnicalDetails>
              </div>

              {/* Separated Controls: Pause/Resume vs. Explicit Disclosure Grant vs. Revoke & Purge */}
              <div className="space-y-2 pt-2 border-t border-line">
                <div className="flex flex-wrap gap-2">
                  {ingestionFlag && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyKey === ingestionFlag}
                      onClick={() => void handleToggleFlag(ingestionFlag, !host.ingestionFlagEnabled)}
                    >
                      {host.ingestionFlagEnabled
                        ? t('pages.painPerception.pauseHost')
                        : t('pages.painPerception.resumeHost')}
                    </Button>
                  )}

                  {canGrant && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyKey === `grant:${hostKey}`}
                      onClick={() => setDisclosureHost(disclosureHost === hostKey ? null : hostKey)}
                    >
                      <ShieldCheck size={14} className="mr-1" />
                      {t('pages.painPerception.openDisclosure')}
                    </Button>
                  )}

                  {canRevoke && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busyKey === `revoke:${hostKey}`}
                      onClick={() => setRevokeHost(revokeHost === hostKey ? null : hostKey)}
                    >
                      <ShieldOff size={14} className="mr-1" />
                      {t('pages.painPerception.revokeAndPurge')}
                    </Button>
                  )}
                </div>

                {/* Inline Disclosure Confirmation (W1: explicit Owner approval) */}
                {disclosureHost === hostKey && (
                  <div className="p-3 bg-surface border border-line rounded-[var(--radius-sm)] space-y-2 text-xs">
                    <p className="text-ink leading-relaxed whitespace-pre-line">
                      {host.currentDisclosureText}
                    </p>
                    <p className="text-ink-3 font-mono">
                      {host.currentDisclosureVersion}
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busyKey === `grant:${hostKey}`}
                        onClick={() => void handleGrantConsent(hostKey)}
                      >
                        {t('pages.painPerception.confirmDisclosureGrant')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setDisclosureHost(null)}
                      >
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </div>
                )}

                {/* Inline Revoke & Purge Confirmation (W4: source_revoked terminal) */}
                {revokeHost === hostKey && (
                  <div className="p-3 bg-surface border border-line rounded-[var(--radius-sm)] space-y-2 text-xs">
                    <p className="text-amber leading-relaxed">
                      {t('pages.painPerception.revokeConfirmBody', {
                        host: t(`pages.painInbox.hosts.${hostKey}`),
                      })}
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busyKey === `revoke:${hostKey}`}
                        onClick={() => void handleRevokeConsent(hostKey)}
                      >
                        {t('pages.painPerception.confirmRevoke')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setRevokeHost(null)}
                      >
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Collapsible 7-Day Pain Perception Flow Status */}
      {showFlowSummary && (
        <div className="bg-panel border border-line rounded-[var(--radius-md)]">
          <button
            type="button"
            className="w-full p-4 flex items-center justify-between text-left"
            onClick={() => setFlowExpanded((prev) => !prev)}
            aria-expanded={flowExpanded}
          >
            <div className="flex items-center gap-2">
              {flowExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <span className="text-sm font-semibold text-ink">
                {t('pages.painPerception.flowTitle')}
              </span>
            </div>
            <span className="text-xs text-ink-3">
              {data.degraded
                ? t('pages.painPerception.flowDegraded')
                : data.hasConfirmableCandidates === null
                  ? t('pages.painPerception.flowUnknown')
                  : data.hasConfirmableCandidates
                    ? t('pages.painPerception.flowActiveCount', { count: metrics.activeInbox.value ?? 0 })
                    : t('pages.painInbox.emptyTitle')}
            </span>
          </button>

          {flowExpanded && (
            <div className="px-4 pb-4 space-y-3 border-t border-line pt-3">
              {data.degraded && (
                <div className="p-3 border border-amber/40 bg-amber/5 rounded-[var(--radius-sm)] text-xs text-amber leading-relaxed">
                  {t('pages.painPerception.flowDegradedBody', {
                    reason: data.degradationReason ?? 'unknown',
                  })}
                </div>
              )}
              <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-xs">
                <div className="p-2 bg-surface rounded-[var(--radius-sm)]">
                  <div className="text-ink-3">{t('pages.painPerception.metrics.totalUserTurns')}</div>
                  <div className="text-base font-mono font-semibold text-ink mt-1" title={metricTitle(metrics.totalUserTurns)}>
                    {metricText(metrics.totalUserTurns)}
                  </div>
                </div>
                <div className="p-2 bg-surface rounded-[var(--radius-sm)]">
                  <div className="text-ink-3">{t('pages.painPerception.metrics.activeInbox')}</div>
                  <div className="text-base font-mono font-semibold text-ink mt-1" title={metricTitle(metrics.activeInbox)}>
                    {metricText(metrics.activeInbox)}
                  </div>
                </div>
                <div className="p-2 bg-surface rounded-[var(--radius-sm)]">
                  <div className="text-ink-3">{t('pages.painPerception.metrics.approved7d')}</div>
                  <div className="text-base font-mono font-semibold text-ink mt-1" title={metricTitle(metrics.approvedLast7d)}>
                    {metricText(metrics.approvedLast7d)}
                  </div>
                </div>
                <div className="p-2 bg-surface rounded-[var(--radius-sm)]">
                  <div className="text-ink-3">{t('pages.painPerception.metrics.acknowledged7d')}</div>
                  <div className="text-base font-mono font-semibold text-ink mt-1" title={metricTitle(metrics.acknowledgedLast7d)}>
                    {metricText(metrics.acknowledgedLast7d)}
                  </div>
                </div>
                <div className="p-2 bg-surface rounded-[var(--radius-sm)]">
                  <div className="text-ink-3">{t('pages.painPerception.metrics.dismissed7d')}</div>
                  <div className="text-base font-mono font-semibold text-ink mt-1" title={metricTitle(metrics.dismissedLast7d)}>
                    {metricText(metrics.dismissedLast7d)}
                  </div>
                </div>
                <div className="p-2 bg-surface rounded-[var(--radius-sm)]">
                  <div className="text-ink-3">{t('pages.painPerception.metrics.painEvents7d')}</div>
                  <div className="text-base font-mono font-semibold text-ink mt-1" title={metricTitle(metrics.painEventsLast7d)}>
                    {metricText(metrics.painEventsLast7d)}
                  </div>
                </div>
              </div>

              <p className="text-xs text-ink-3">
                {t('pages.painPerception.dedupNote', {
                  openclaw: metricText(metrics.userTurns.openclaw),
                  codex: metricText(metrics.userTurns.codex),
                  workbuddy: metricText(metrics.userTurns.workbuddy),
                })}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
