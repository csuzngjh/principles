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
import { Check, Eye, X, ArrowRight, RefreshCw, Inbox, Clock3 } from 'lucide-react';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { PageLoading } from '../../components/layout/page-loading.js';
import { StatePanel } from '../../components/ui/state-panel.js';
import {
  fetchPainInbox,
  fetchPainPerceptionConfig,
  approvePainInboxItem,
  dismissPainInboxItem,
  snoozePainInboxItem,
  unsnoozePainInboxItem,
  type PainInboxSnoozePreset,
  type PainInboxItemData,
  type PainInboxHostKind,
} from '../../api.js';
import { formatDate } from '../../utils/format-date.js';
import { parsePainInboxItem, parsePainInboxList, type PainInboxListData } from '../../api-pain-perception.js';
import type { ItemSource, MergedSource } from '../../utils/console-target.js';
import { actingAs, useConsoleTargetState } from '../../utils/console-target-store.js';
import { readScoped } from '../../utils/scope-read.js';
import { ReadScopeNotice } from '../../components/scope/read-scope-notice.js';
import { SourceChip } from '../../components/scope/source-chip.js';

/**
 * The identity of a signal in this tab's own state (busy, pending dismiss,
 * timers, menus): the record of its workspace. Two workspaces may hold the
 * same item id; acting on one must never look like acting on the other.
 */
function keyOf(item: PainInboxItemData): string {
  return item.workspace == null ? item.itemId : `${item.workspace.workspaceRef}|${item.itemId}`;
}

const UNDO_DELAY_MS = 5000;
const SNOOZE_PRESETS: readonly PainInboxSnoozePreset[] = ['24h', '3d', '7d'];
const REFRESH_RETRY_MS = 60_000;
const REFRESH_MAX_MS = 24 * 60 * 60 * 1000;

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
  const [snoozedView, setSnoozedView] = useState(false);
  const [snoozeMenuId, setSnoozeMenuId] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [pendingDismissIds, setPendingDismissIds] = useState<Set<string>>(new Set());
  const [approvedBanner, setApprovedBanner] = useState<ApprovedBanner | null>(null);
  const { catalog } = useConsoleTargetState();

  const dismissTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const inboxLoadId = useRef(0);
  const inboxLoadPending = useRef(false);
  // What the inbox read could not see across the scope (all-hosts scope only).
  const [unread, setUnread] = useState<{ failed: readonly MergedSource<unknown>[]; read: { ok: number; total: number } | null } | null>(null);
  const loadInbox = useCallback(async (showLoading = true) => {
    const loadId = ++inboxLoadId.current;
    inboxLoadPending.current = true;
    if (showLoading) setLoading(true);
    // Across the scope in the all-hosts scope — every signal stamped with the
    // workspace it is a record of — else the one workspace's own answer.
    const read = await readScoped<PainInboxListData, PainInboxItemData>(
      '/api/pain-inbox?includeSnoozed=true', parsePainInboxList,
      { list: { field: 'items', validateItem: parsePainInboxItem }, one: () => fetchPainInbox(undefined, { includeSnoozed: true }) },
    );
    if (loadId !== inboxLoadId.current) return;
    inboxLoadPending.current = false;
    if (read.failure !== null) {
      if (showLoading) setError(read.failure.message);
    } else {
      setItems(read.rows.map(({ row, source }) => (source === null ? row : { ...row, workspace: source })));
      setUnread(read.failed.length === 0 ? null : { failed: read.failed, read: read.read });
      setError(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    let active = true;
    void loadInbox();
    void fetchPainPerceptionConfig().then((res) => {
      if (active && res.success) setWorkspaceName(res.data.workspaceName);
    });
    return () => {
      active = false;
      inboxLoadId.current++;
      inboxLoadPending.current = false;
    };
  }, [loadInbox]);

  useEffect(() => {
    const deadlines = items.flatMap((item) => item.snoozedUntil ? [Date.parse(item.snoozedUntil)] : []);
    if (deadlines.length === 0) return;
    // The server classifies tabs; the browser only refreshes at the next
    // deadline. Cap waits for the browser's timer range. Recheck after waking.
    const next = deadlines.reduce((earliest, deadline) => Math.min(earliest, deadline), Infinity);
    const refresh = () => { void loadInbox(false); };
    const delay = Math.max(1000, Math.min(REFRESH_MAX_MS, next - Date.now()));
    const timer = setTimeout(refresh, delay);
    // Retry if a wake request failed while the laptop was offline.
    const retryTimer = setInterval(refresh, REFRESH_RETRY_MS);
    window.addEventListener('focus', refresh);
    return () => {
      clearTimeout(timer);
      clearInterval(retryTimer);
      window.removeEventListener('focus', refresh);
    };
  }, [items, loadInbox]);

  useEffect(() => {
    const timers = dismissTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const hostItems = items.filter((item) => (hostFilter === 'all' || item.hostKind === hostFilter));
  const snoozedCount = hostItems.filter((item) => item.snoozedUntil !== null).length;
  const visibleItems = hostItems.filter((item) =>
    (item.snoozedUntil !== null) === snoozedView && !pendingDismissIds.has(keyOf(item)),
  );

  const handleSnooze = useCallback(async (item: PainInboxItemData, preset?: PainInboxSnoozePreset) => {
    setSnoozeMenuId(null);
    setBusyIds((prev) => new Set(prev).add(keyOf(item)));
    const res = preset
      ? await actingAs(item.workspace ?? null, () => snoozePainInboxItem(item.itemId, preset))
      : await actingAs(item.workspace ?? null, () => unsnoozePainInboxItem(item.itemId));
    if (!res.success) {
      toast.error(t(res.code === 'inbox_snooze_schema_incompatible'
        ? 'pages.painInbox.snoozeSchemaIncompatible'
        : preset ? 'pages.painInbox.snoozeFailed' : 'pages.painInbox.unsnoozeFailed'));
    } else {
      const result = res.data;
      if (result.disposition === 'already_resolved') {
        toast.info(t('pages.painInbox.snoozeAlreadyResolved'));
      } else {
        setItems((prev) => prev.map((candidate) => keyOf(candidate) === keyOf(item)
          ? { ...candidate, snoozedUntil: result.disposition === 'snoozed' ? result.snoozedUntil : null }
          : candidate));
      }
      await loadInbox(false);
    }
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(keyOf(item));
      return next;
    });
  }, [loadInbox, t]);

  const removeResolvedItem = useCallback((key: string) => {
    setItems((prev) => prev.filter((item) => keyOf(item) !== key));
    // A list request started before the action resolved may have stale data.
    // Replace it rather than orphaning its foreground loading state.
    if (inboxLoadPending.current) {
      setLoading(false);
      void loadInbox(false);
    }
  }, [loadInbox]);

  const handleApprove = useCallback(async (item: PainInboxItemData, acknowledgeOnly: boolean) => {
    setApprovedBanner(null);
    setBusyIds((prev) => new Set(prev).add(keyOf(item)));
    const res = await actingAs(item.workspace ?? null, () => approvePainInboxItem(item.itemId, { acknowledgeOnly }));
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.delete(keyOf(item));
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
    switch (result.disposition) {
      case 'inbox_approved':
      case 'already_approved':
        // Even a previously approved item must name a persisted Pain and
        // task before the UI can safely advertise diagnosis progress.
        if (!result.canonicalPainId || !result.diagnosticianTaskId) {
          toast.error(t('pages.painInbox.approvalOutcomeUnknown'));
          return;
        }
        removeResolvedItem(keyOf(item));
        setApprovedBanner('diagnosis_queued');
        toast.success(t(result.disposition === 'already_approved'
          ? 'pages.painInbox.alreadyApproved'
          : 'pages.painInbox.approvedSuccess'));
        return;
      case 'acknowledged_observation':
        removeResolvedItem(keyOf(item));
        setApprovedBanner('acknowledged_observation');
        toast.success(t('pages.painInbox.acknowledgedSuccess'));
        return;
      case 'expired':
      case 'source_revoked':
        removeResolvedItem(keyOf(item));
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
  }, [removeResolvedItem, t]);

  const scheduleDismiss = useCallback((item: PainInboxItemData) => {
    if (dismissTimersRef.current.has(keyOf(item))) return;
    setPendingDismissIds((prev) => new Set(prev).add(keyOf(item)));

    const timer = setTimeout(() => {
      dismissTimersRef.current.delete(keyOf(item));
      void (async () => {
        const res = await actingAs(item.workspace ?? null, () => dismissPainInboxItem(item.itemId, 'owner_dismissed'));
        if (!res.success) {
          setPendingDismissIds((prev) => {
            const next = new Set(prev);
            next.delete(keyOf(item));
            return next;
          });
          toast.error(t('pages.painInbox.dismissFailed'), { description: res.error });
          return;
        }
        removeResolvedItem(keyOf(item));
        setPendingDismissIds((prev) => {
          const next = new Set(prev);
          next.delete(keyOf(item));
          return next;
        });
      })();
    }, UNDO_DELAY_MS);

    dismissTimersRef.current.set(keyOf(item), timer);

    toast(t('pages.painInbox.dismissScheduled'), {
      duration: UNDO_DELAY_MS,
      action: {
        label: t('pages.painInbox.undo'),
        onClick: () => {
          const activeTimer = dismissTimersRef.current.get(keyOf(item));
          if (activeTimer) {
            clearTimeout(activeTimer);
            dismissTimersRef.current.delete(keyOf(item));
          }
          setPendingDismissIds((prev) => {
            const next = new Set(prev);
            next.delete(keyOf(item));
            return next;
          });
        },
      },
    });
  }, [removeResolvedItem, t]);

  const handleBatchDismiss = useCallback(() => {
    for (const item of visibleItems) {
      if (!busyIds.has(keyOf(item))) scheduleDismiss(item);
    }
  }, [visibleItems, busyIds, scheduleDismiss]);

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
        if (current && !busyIds.has(keyOf(current))) {
          event.preventDefault();
          void handleApprove(current, false);
        }
      } else if (event.key === 'd') {
        const current = visibleItems[selectedIndex];
        if (current && !busyIds.has(keyOf(current))) {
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
                onClick={() => {
                  setHostFilter(opt);
                  setSelectedIndex(0);
                  setSnoozeMenuId(null);
                }}
              >
                {t(`pages.painInbox.hosts.${opt}`)}
              </Button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {!snoozedView && visibleItems.length > 0 && (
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

      <div className="flex items-center gap-2" role="group" aria-label={t('pages.painInbox.filterByReminder')}>
        <Button type="button" size="sm" variant={snoozedView ? 'ghost' : 'outline'} aria-pressed={!snoozedView}
          onClick={() => { setSnoozedView(false); setSelectedIndex(0); setSnoozeMenuId(null); }}>
          {t('pages.painInbox.pendingView')}
        </Button>
        <Button type="button" size="sm" variant={snoozedView ? 'outline' : 'ghost'} aria-pressed={snoozedView}
          onClick={() => { setSnoozedView(true); setSelectedIndex(0); setSnoozeMenuId(null); }}>
          {t('pages.painInbox.snoozedView', { count: snoozedCount })}
        </Button>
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

      {/* What could not be read across the scope, before anything counted over it. */}
      {unread !== null && (
        <ReadScopeNotice failed={unread.failed} read={unread.read} onRetry={() => void loadInbox(false)} catalog={catalog} />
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

      {!loading && !error && visibleItems.length === 0 && unread === null && (
        <div className="p-6 bg-panel border border-line rounded-[var(--radius-md)] text-center space-y-2">
          <Inbox size={24} className="mx-auto text-ink-3" aria-hidden />
          <h3 className="text-base font-medium text-ink">
            {t(snoozedView ? 'pages.painInbox.snoozedEmptyTitle' : 'pages.painInbox.emptyTitle')}
          </h3>
          <p className="text-sm text-ink-3 max-w-lg mx-auto">
            {t(snoozedView ? 'pages.painInbox.snoozedEmptyDescription' : 'pages.painInbox.emptyDescription')}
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
            const isBusy = busyIds.has(keyOf(item));
            const isSnoozeMenuOpen = snoozeMenuId === keyOf(item);
            const isNeutralCorrection =
              item.signalKind === 'mid_confidence_correction' &&
              item.emotionTone !== 'frustrated';

            return (
              <article
                key={keyOf(item)}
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
                    {item.workspace != null && <SourceChip source={item.workspace} />}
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

                {item.assistantContext && (
                  <p className="text-xs text-ink-3 leading-relaxed">
                    <strong>
                      {item.assistantContextKind === 'explicit'
                        ? t('pages.painInbox.assistantContext')
                        : t('pages.painInbox.relatedAssistantContext')}
                    </strong> {item.assistantContext}
                  </p>
                )}
                <p className="text-sm text-ink leading-relaxed">
                  {item.excerpt || t('pages.painInbox.missingFeedback')}
                </p>

                {item.reasoning && (
                  <p className="text-xs text-ink-3 leading-relaxed">
                    <strong>{t('pages.painInbox.modelReason')}</strong> {item.reasoning}
                  </p>
                )}

                {snoozedView && item.snoozedUntil && (
                  <p className="text-xs text-ink-3">
                    {t('pages.painInbox.remindAt', {
                      date: formatDate(item.snoozedUntil, i18n.language, { ...DATETIME_OPTS, year: 'numeric' }),
                    })}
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
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy || item.status === 'inbox_approving'}
                    aria-expanded={snoozedView ? undefined : isSnoozeMenuOpen}
                    onClick={() => snoozedView
                      ? void handleSnooze(item)
                      : setSnoozeMenuId(isSnoozeMenuOpen ? null : keyOf(item))}
                  >
                    <Clock3 size={14} className="mr-1" aria-hidden />
                    {t(snoozedView ? 'pages.painInbox.unsnooze' : 'pages.painInbox.snooze')}
                  </Button>
                </div>
                {!snoozedView && isSnoozeMenuOpen && (
                  <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('pages.painInbox.snoozeOptions')}>
                    {SNOOZE_PRESETS.map((preset) => (
                      <Button key={preset} type="button" size="sm" variant="outline" disabled={isBusy}
                        onClick={() => void handleSnooze(item, preset)}>
                        {t(`pages.painInbox.snoozePresets.${preset}`)}
                      </Button>
                    ))}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
