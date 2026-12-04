/**
 * PainInboxTab — Owner confirmation inbox for mid-confidence deviations
 * (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R2-4 / TD §3).
 *
 * - Default leading tab inside /pain (zero new sidebar items)
 * - Shows workspace badge, host filter, batch dismiss, keyboard shortcuts
 *   (j/k select, a confirm, d dismiss), 5-second undo on dismiss,
 *   [View diagnosis progress ->] link after approval, and "Mark acknowledged
 *   observation" for neutral corrections without forcing an emotion label.
 * - Honest empty state ("No confirmable candidates yet"), never claiming hosts
 *   are running smoothly.
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Check, Eye, X, ArrowRight, RefreshCw, Inbox } from 'lucide-react';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { PageLoading } from '../../components/layout/page-loading.js';
import { StatePanel } from '../../components/ui/state-panel.js';
import {
  fetchPainInbox,
  fetchPainPerceptionConfig,
  approvePainInboxItem,
  dismissPainInboxItem,
  type PainInboxItemData,
  type PainInboxHostKind,
} from '../../api.js';
import { formatDate } from '../../utils/format-date.js';

const UNDO_DELAY_MS = 5000;

const DATETIME_OPTS: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
};

interface PainInboxTabProps {
  readonly onViewEvidence?: () => void;
}

type HostFilter = 'all' | PainInboxHostKind;

type ApprovedBanner = 'diagnosis_queued' | 'acknowledged_observation';

export function PainInboxTab({ onViewEvidence }: PainInboxTabProps) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<PainInboxItemData[]>([]);
  const [workspaceName, setWorkspaceName] = useState<string>('');
  const [hostFilter, setHostFilter] = useState<HostFilter>('all');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [pendingDismissIds, setPendingDismissIds] = useState<Set<string>>(new Set());
  const [approvedBanner, setApprovedBanner] = useState<ApprovedBanner | null>(null);

  const dismissTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const loadInbox = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [inboxRes, perceptionRes] = await Promise.all([
      fetchPainInbox(hostFilter === 'all' ? undefined : hostFilter),
      fetchPainPerceptionConfig(),
    ]);
    if (!inboxRes.success) {
      setError(inboxRes.error);
      setLoading(false);
      return;
    }
    setItems(inboxRes.data.items);
    if (perceptionRes.success) {
      setWorkspaceName(perceptionRes.data.workspaceName);
    }
    setSelectedIndex(0);
    setLoading(false);
  }, [hostFilter]);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  useEffect(() => {
    const timers = dismissTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const visibleItems = items.filter((item) => !pendingDismissIds.has(item.itemId));

  const handleApprove = useCallback(async (item: PainInboxItemData, acknowledgeOnly: boolean) => {
    setApprovedBanner(null);
    setBusyIds((prev) => new Set(prev).add(item.itemId));
    const res = await approvePainInboxItem(item.itemId, { acknowledgeOnly });
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(item.itemId);
      return next;
    });
    if (!res.success) {
      toast.error(t('pages.painInbox.approveFailed'), { description: res.error });
      return;
    }
    const result = res.data;
    if (!result.ok) {
      toast.error(t('pages.painInbox.approveFailed'));
      return;
    }
    const removeItem = () => setItems((prev) => prev.filter((x) => x.itemId !== item.itemId));
    switch (result.disposition) {
      case 'inbox_approved':
      case 'already_approved':
        // Even a previously approved item must name a persisted Pain and
        // task before the UI can safely advertise diagnosis progress.
        if (!result.canonicalPainId || !result.diagnosticianTaskId) {
          toast.error(t('pages.painInbox.approvalOutcomeUnknown'));
          return;
        }
        removeItem();
        setApprovedBanner('diagnosis_queued');
        toast.success(t(result.disposition === 'already_approved'
          ? 'pages.painInbox.alreadyApproved'
          : 'pages.painInbox.approvedSuccess'));
        return;
      case 'acknowledged_observation':
        removeItem();
        setApprovedBanner('acknowledged_observation');
        toast.success(t('pages.painInbox.acknowledgedSuccess'));
        return;
      case 'expired':
      case 'source_revoked':
        removeItem();
        toast.info(t(result.disposition === 'expired'
          ? 'pages.painInbox.approvalExpired'
          : 'pages.painInbox.approvalSourceRevoked'));
        return;
      case 'already_in_progress':
        toast.info(t('pages.painInbox.approvalInProgress'));
        return;
      default:
        toast.error(t('pages.painInbox.approvalOutcomeUnknown'));
    }
  }, [t]);

  const scheduleDismiss = useCallback((item: PainInboxItemData) => {
    if (dismissTimersRef.current.has(item.itemId)) return;
    setPendingDismissIds((prev) => new Set(prev).add(item.itemId));

    const timer = setTimeout(() => {
      dismissTimersRef.current.delete(item.itemId);
      void (async () => {
        const res = await dismissPainInboxItem(item.itemId, 'owner_dismissed');
        if (!res.success) {
          setPendingDismissIds((prev) => {
            const next = new Set(prev);
            next.delete(item.itemId);
            return next;
          });
          toast.error(t('pages.painInbox.dismissFailed'), { description: res.error });
          return;
        }
        setItems((prev) => prev.filter((x) => x.itemId !== item.itemId));
        setPendingDismissIds((prev) => {
          const next = new Set(prev);
          next.delete(item.itemId);
          return next;
        });
      })();
    }, UNDO_DELAY_MS);

    dismissTimersRef.current.set(item.itemId, timer);

    toast(t('pages.painInbox.dismissScheduled'), {
      duration: UNDO_DELAY_MS,
      action: {
        label: t('pages.painInbox.undo'),
        onClick: () => {
          const activeTimer = dismissTimersRef.current.get(item.itemId);
          if (activeTimer) {
            clearTimeout(activeTimer);
            dismissTimersRef.current.delete(item.itemId);
          }
          setPendingDismissIds((prev) => {
            const next = new Set(prev);
            next.delete(item.itemId);
            return next;
          });
        },
      },
    });
  }, [t]);

  const handleBatchDismiss = useCallback(() => {
    for (const item of visibleItems) {
      scheduleDismiss(item);
    }
  }, [visibleItems, scheduleDismiss]);

  // Keyboard shortcuts: j/k navigate, a approve, d dismiss
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (visibleItems.length === 0) return;

      if (event.key === 'j') {
        event.preventDefault();
        setSelectedIndex((prev) => Math.min(visibleItems.length - 1, prev + 1));
      } else if (event.key === 'k') {
        event.preventDefault();
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (event.key === 'a') {
        const current = visibleItems[selectedIndex];
        if (current && !busyIds.has(current.itemId)) {
          event.preventDefault();
          void handleApprove(current, false);
        }
      } else if (event.key === 'd') {
        const current = visibleItems[selectedIndex];
        if (current && !busyIds.has(current.itemId)) {
          event.preventDefault();
          scheduleDismiss(current);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visibleItems, selectedIndex, busyIds, handleApprove, scheduleDismiss]);

  const hostOptions: readonly HostFilter[] = ['all', 'openclaw', 'codex', 'workbuddy'];

  return (
    <div className="space-y-4">
      {/* Toolbar: workspace badge, host filter, batch dismiss, refresh */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-panel border border-line rounded-[var(--radius-md)]">
        <div className="flex flex-wrap items-center gap-2">
          {workspaceName && (
            <Badge variant="outline">
              {t('pages.painInbox.workspaceBadge', { name: workspaceName })}
            </Badge>
          )}
          <div className="flex items-center gap-1" role="group" aria-label={t('pages.painInbox.filterByHost')}>
            {hostOptions.map((opt) => (
              <Button
                key={opt}
                type="button"
                size="sm"
                variant={hostFilter === opt ? 'default' : 'ghost'}
                onClick={() => setHostFilter(opt)}
              >
                {t(`pages.painInbox.hosts.${opt}`)}
              </Button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {visibleItems.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleBatchDismiss}
            >
              {t('pages.painInbox.batchDismiss', { count: visibleItems.length })}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void loadInbox()}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span className="ml-1">{t('common.refresh')}</span>
          </Button>
        </div>
      </div>

      {/* Post-approval progress jump banner */}
      {approvedBanner && (
        <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-panel border border-line rounded-[var(--radius-md)]">
          <div className="text-sm text-ink">
            {approvedBanner === 'acknowledged_observation'
              ? t('pages.painInbox.acknowledgedBanner')
              : t('pages.painInbox.approvedBanner')}
          </div>
          {approvedBanner === 'diagnosis_queued' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                if (onViewEvidence) {
                  onViewEvidence();
                } else {
                  navigate('/focus');
                }
              }}
            >
              <span>{t('pages.painInbox.viewDiagnosisProgress')}</span>
              <ArrowRight size={14} className="ml-1" />
            </Button>
          )}
        </div>
      )}

      {/* Loading / Error / Empty / List */}
      {loading && <PageLoading cardCount={3} label={t('common.loading')} />}

      {!loading && error && (
        <StatePanel
          kind="unreachable"
          title={t('pages.painInbox.loadErrorTitle')}
          body={error}
          action={{ label: t('common.retry'), onClick: () => void loadInbox() }}
        />
      )}

      {!loading && !error && visibleItems.length === 0 && (
        <div className="p-6 bg-panel border border-line rounded-[var(--radius-md)] text-center space-y-2">
          <Inbox size={24} className="mx-auto text-ink-3" aria-hidden />
          <h3 className="text-base font-medium text-ink">
            {t('pages.painInbox.emptyTitle')}
          </h3>
          <p className="text-sm text-ink-3 max-w-lg mx-auto">
            {t('pages.painInbox.emptyDescription')}
          </p>
        </div>
      )}

      {!loading && !error && visibleItems.length > 0 && (
        <div className="space-y-3">
          <p className="text-xs text-ink-3">
            {t('pages.painInbox.shortcutsHint')}
          </p>
          {visibleItems.map((item, idx) => {
            const isSelected = idx === selectedIndex;
            const isBusy = busyIds.has(item.itemId);
            const isNeutralCorrection =
              item.signalKind === 'mid_confidence_correction' &&
              item.emotionTone !== 'frustrated';

            return (
              <article
                key={item.itemId}
                onClick={() => setSelectedIndex(idx)}
                className={`p-4 bg-panel border rounded-[var(--radius-md)] space-y-3 transition-colors ${
                  isSelected ? 'border-ink' : 'border-line'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">
                      {t(`pages.painInbox.hosts.${item.hostKind}`)}
                    </Badge>
                    <Badge variant="secondary">
                      {t(`pages.painInbox.signalKinds.${item.signalKind}`, {
                        defaultValue: item.signalKind,
                      })}
                    </Badge>
                    {typeof item.confidence === 'number' && (
                      <span className="text-xs font-mono text-ink-3">
                        {t('pages.painInbox.confidence', {
                          pct: Math.round(item.confidence * 100),
                        })}
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-ink-3 font-mono">
                    {formatDate(item.createdAt, i18n.language, DATETIME_OPTS)}
                  </span>
                </div>

                <p className="text-sm text-ink leading-relaxed">
                  {item.excerpt}
                </p>

                {item.reasoning && (
                  <p className="text-xs text-ink-3 leading-relaxed">
                    {item.reasoning}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => void handleApprove(item, false)}
                  >
                    <Check size={14} className="mr-1" />
                    {t('pages.painInbox.confirmPain')}
                  </Button>

                  {isNeutralCorrection && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => void handleApprove(item, true)}
                    >
                      <Eye size={14} className="mr-1" />
                      {t('pages.painInbox.markAcknowledged')}
                    </Button>
                  )}

                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => scheduleDismiss(item)}
                  >
                    <X size={14} className="mr-1" />
                    {t('pages.painInbox.dismiss')}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
