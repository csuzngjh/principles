/**
 * 今天 — the only daily entry.
 *
 */
import { useCallback, useEffect, useState } from 'react';
import { targetAddress } from '../../utils/console-target.js';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { fullMaterialsPath } from '../reflection/JudgmentSheet.js';
import { TodayReading, useTodayOpening } from './TodayReading.js';
import { RuleGlance } from './RuleGlance.js';
import { DailyThoughtCard } from '../../components/focus/daily-thought-card.js';
import { HostActivityRail } from './HostActivityRail.js';
import { PageShell } from '../../components/layout/page-shell.js';
import { PageLoading } from '../../components/layout/page-loading.js';
import { StatePanel } from '../../components/ui/state-panel.js';
import { Button } from '../../components/ui/button.js';
import { ReadScopeNotice } from '../../components/scope/read-scope-notice.js';
import { fetchAllActivations } from '../../api.js';
import { getConsoleTargetState, readScopeOf, useConsoleTargetState } from '../../utils/console-target-store.js';
import { readScoped } from '../../utils/scope-read.js';
import { validateActivationRecord, validateActivations } from '../../utils/validators/activation.js';
import type { ActivationRecordData, ActivationsData } from '../../utils/validators/activation.js';
import { loadReviewData, type ReviewLoadResult } from '../review/review-data.js';
import { reviewItemPath, splitReviewQueue, type ReviewItem } from '../review/review-items.js';
import {
  countDecisions,
  isSessionForToday,
  localDateKey,
  readReviewSession,
  writeReviewSession,
  type ReviewSession,
} from '../review/review-session.js';

export interface TodayPageProps {
  featureFlags?: Record<string, { enabled: boolean } | undefined>;
}

function openSession(ordered: readonly ReviewItem[]): ReviewSession {
  const now = new Date();
  return {
    date: localDateKey(now),
    queueIds: ordered.map((item) => item.id),
    currentIndex: 0,
    skippedIds: [],
    decisions: [],
    lastSeenAt: now.toISOString(),
  };
}

/**
 * How many approved principles are guarding the agents: one workspace's own,
 * or — in the all-hosts scope — every workspace's. A count over only some of
 * the workspaces is not the count, so a partial read answers "unknown" (null).
 */
async function countActiveGuards(): Promise<number | null> {
  if (readScopeOf(getConsoleTargetState()).kind !== 'all') {
    const response = await fetchAllActivations();
    if (!response.success || !Array.isArray(response.data?.activations)) return null;
    return new Set(response.data.activations
      .filter((entry) => entry.status === 'active').map((entry) => entry.principleId || entry.activationId)).size;
  }
  const read = await readScoped<ActivationsData, ActivationRecordData>('/api/activations', validateActivations,
    { list: { field: 'activations', validateItem: validateActivationRecord } });
  if (read.failure !== null || read.partial) return null;
  return new Set(read.rows
    .filter(({ row }) => row.status === 'active')
    .map(({ row, source }) => `${source?.workspaceRef ?? ''}|${row.principleId || row.activationId}`)).size;
}

export function TodayPage(_props: TodayPageProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [result, setResult] = useState<ReviewLoadResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      // Navigation flags do not change the queue. Their late arrival must not restart this read.
      const loaded = await loadReviewData({ t });
      setResult(loaded);
      setStatus('ready');
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('pages.today.error'));
      setStatus('error');
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  if (status === 'loading' && result === null) {
    return (
      <PageShell>
        <PageLoading cardCount={1} label={t('common.loading')} slowLabel={t('pages.today.loading')} />
      </PageShell>
    );
  }

  if (status === 'error' || result === null) {
    return (
      <PageShell>
        <h1 className="mb-4 text-title font-semibold text-ink">{t('pages.today.heading')}</h1>
        <StatePanel
          kind="unreachable"
          title={t('pages.today.error')}
          technical={errorMessage ?? undefined}
          action={{ label: t('common.retry'), onClick: () => { void load(); } }}
          testId="today-error-state"
        />
      </PageShell>
    );
  }

  return <TodaySpread result={result} retry={load} retrying={status === 'loading'} />;
}

function TodaySpread({ result, retry, retrying }: {
  result: ReviewLoadResult;
  retry: () => Promise<void>;
  retrying: boolean;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const queue = splitReviewQueue(result.items);
  const storedSession = readReviewSession();
  const session = isSessionForToday(storedSession) ? storedSession : null;
  // The server queue is the source of truth for what is still readable today.
  // The stored session only supplies ordering/resume position — never the
  // remaining set. Using the session queue to crop the list hid items that
  // arrived after the session started and let the page claim the day was
  // finished while the queue still had entries.
  const handled = new Set<string>(
    session === null ? [] : [...session.decisions.map((entry) => entry.id), ...session.skippedIds],
  );
  const unhandledItems = queue.ordered.filter((item) => !handled.has(item.id));
  const queueIndex = new Map(queue.ordered.map((item, index) => [item.id, index]));
  const resumeRank = (itemId: string): number => {
    if (session === null) return Number.MAX_SAFE_INTEGER;
    const index = session.queueIds.indexOf(itemId);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  const resumableIdList = [...unhandledItems]
    .sort((a, b) => resumeRank(a.id) - resumeRank(b.id) || (queueIndex.get(a.id) ?? 0) - (queueIndex.get(b.id) ?? 0))
    .map((item) => item.id);
  const unhandledIds = new Set(unhandledItems.map((item) => item.id));
  const counts = session !== null ? countDecisions(session) : null;
  const handledCount = session !== null ? session.decisions.length + session.skippedIds.length : 0;
  // Deferred entries stay pending on the server, so "finished" cannot require
  // an empty server queue — it requires nothing left that this session has not
  // already handled. Deferred entries are re-openable from the finished page.
  const finishedToday = session !== null && unhandledItems.length === 0 && handledCount > 0;

  const todayRemaining = queue.today.filter((item) => unhandledIds.has(item.id));
  const leftoverRemaining = queue.leftover.filter((item) => unhandledIds.has(item.id));
  const orderedRemaining = [...todayRemaining, ...leftoverRemaining];
  // A re-parked prompt returns here instead of auto-advancing. Put it
  // behind the other parked cards, but only offer items still on the server.
  const parkedOrder = new Map(session?.skippedIds.map((id, index) => [id, index]));
  const deferredItems = queue.ordered.filter(item => parkedOrder.has(item.id))
    .sort((a, b) => parkedOrder.get(a.id)! - parkedOrder.get(b.id)!);
  const first = session === null
    ? orderedRemaining[0]
    : unhandledItems.find(item => item.id === resumableIdList[0]);
  // Read only after the Owner asks to reopen. Stay with the exact parked
  // record, even if a different item is now first in the evidence chain.
  const [requested, setRequested] = useState<ReviewItem>();
  const reopening = finishedToday && requested === deferredItems[0] ? requested : undefined;
  const opening = first ?? reopening;
  const source = useTodayOpening(opening, result.approvalsOf(opening?.source ?? null));
  const readySource = source?.kind === 'ready' ? source : null;
  const readFailed = result.readFailed;
  const partial = readFailed || result.unavailable.length > 0 || result.statusNotices.length > 0;
  const elsewhere = !first && result.workbenchOnly;
  const [activeGuardCount, setActiveGuardCount] = useState<number | null>(null);
  const calmReceiptVisible = (finishedToday || queue.ordered.length === 0) && !partial && !elsewhere;
  const targetState = useConsoleTargetState();
  const catalog = targetState.catalog;

  useEffect(() => {
    if (!calmReceiptVisible) {
      setActiveGuardCount(null);
      return;
    }
    let active = true;
    let request: Promise<number | null> | undefined;
    try {
      request = countActiveGuards();
    } catch {
      return;
    }
    if (!request) return;
    void Promise.resolve(request)
      .then((count) => { if (active) setActiveGuardCount(count); })
      .catch(() => {
        // Silent fail-open: Today stays calm even if the activations summary is unavailable.
      });
    return () => { active = false; };
  }, [calmReceiptVisible]);
  const statusTestId = result.fatal !== null ? 'today-error-state' : 'today-partial';
  const readStatus = partial && (
    <section className="today-status-note" data-testid={statusTestId} aria-busy={retrying || undefined}>
      <div role="status">
        {readFailed && (
          <p className="today-status-line">
            {t(result.fatal !== null ? 'pages.today.error' : 'pages.today.requestFailed')}
          </p>
        )}
        {result.statusNotices.map(notice => <p className="today-status-line" key={notice}>{notice}</p>)}
      </div>
      {readFailed && <Button type="button" className="today-retry mt-4 min-h-11" disabled={retrying} onClick={() => { void retry(); }}>
        {t('common.retry')}
      </Button>}
    </section>
  );
  // Hand the same version to the existing decision reader. Without a
  // verified preview (including deferred items) read the exact approval
  // in the workbench instead of using an unversioned quick approval.
  const openItem = useCallback((item: ReviewItem, replace = false) => {
    if (item === opening && readySource) {
      navigate(readySource.target.to, { state: readySource.target.state, replace });
    } else {
      navigate(reviewItemPath(item), { state: { todayReviewId: item.id }, replace });
    }
  }, [navigate, opening, readySource]);

  // Reopening does not start a session, clear the recap or make a decision.
  useEffect(() => {
    if (reopening && source !== undefined) openItem(reopening);
  }, [reopening, source, openItem]);

  // “Next” is an explicit request; resolve it from the same still-pending queue,
  // never from a stale link or from a second independently ordered list.
  useEffect(() => {
    if (location.state?.nextJudgment !== true) return;
    if (first && source === undefined) return;
    if (first) openItem(first, true);
    else navigate('/focus', { replace: true });
  }, [first, location.state, navigate, openItem, source]);

  function writeAndGo(ordered: readonly ReviewItem[]): void {
    const [item] = ordered;
    if (!item || source === undefined) return;
    writeReviewSession(openSession(ordered));
    openItem(item);
  }

  function resume(): void {
    if (session === null || !first || source === undefined) return;
    writeReviewSession({ ...session, lastSeenAt: new Date().toISOString() });
    openItem(first);
  }

  const progressLine = counts && !finishedToday && handledCount > 0 ? (
    <p className="today-progress" data-testid="today-progress">
      {[
        counts.approved > 0 && t('pages.today.finished.approved', { count: counts.approved }),
        counts.rejected > 0 && t('pages.today.finished.rejected', { count: counts.rejected }),
        counts.deferred > 0 && t('pages.today.finished.deferred', { count: counts.deferred }),
      ].filter(Boolean).join(t('pages.today.finished.separator'))}
    </p>
  ) : null;

  // State A's primary action strictly reuses the original branch behaviour:
  // a fresh day starts the session (writeAndGo) and an existing same-day
  // session resumes it. The data-testids stay what tests and Owners know.
  const resumeAction = (
    <div className="today-actions today-reading-actions" data-testid="today-resume">
      <Button
        type="button"
        size="lg"
        data-testid="today-continue"
        disabled={source === undefined}
        onClick={resume}
        className="today-begin min-h-11"
      >
        {t('pages.judgment.continue')}
      </Button>
      <Link to="/activation" className="today-text-link">
        {t('pages.today.activePrinciples')}
      </Link>
      <span className="today-count">{t('pages.today.remaining', { count: resumableIdList.length })}</span>
    </div>
  );

  const entryAction = (
    <div className="today-actions today-reading-actions" data-testid="today-entry">
      <Button
        type="button"
        size="lg"
        data-testid="today-start"
        disabled={source === undefined}
        onClick={() => writeAndGo(orderedRemaining)}
        className="today-begin min-h-11"
      >
        {t('pages.today.readThis')}
      </Button>
      <Link to="/activation" className="today-text-link">
        {t('pages.today.activePrinciples')}
      </Link>
      <span className="today-entry-counts">
        <span className="today-count">
          {todayRemaining.length > 0
            ? t('pages.today.count', { count: todayRemaining.length })
            : t('pages.today.leftoverOnly', { count: leftoverRemaining.length })}
        </span>
        {todayRemaining.length > 0 && leftoverRemaining.length > 0 && (
          <span className="today-leftover">{t('pages.today.earlier', { count: leftoverRemaining.length })}</span>
        )}
      </span>
    </div>
  );

  const workbenchOnlyBlock = !first && elsewhere && !partial ? (
    <section data-testid="today-workbench-only" className="today-workbench-only">
      <h2 className="today-lead-headline">{t('pages.today.workbenchOnlyTitle')}</h2>
      <p className="today-prose">{t('pages.today.workbenchOnlyBody')}</p>
      <div className="today-actions">
        <Link to={fullMaterialsPath()} className="today-primary-link">
          {t('pages.today.workbenchOnlyAction')}
        </Link>
      </div>
    </section>
  ) : null;

  const finishedBlock = finishedToday && counts !== null ? (
    <div className={partial || elsewhere ? 'today-recap' : 'today-recap today-calm'} data-testid={partial || elsewhere ? 'today-session-recap' : 'today-finished'}>
      {!partial && !elsewhere && <h2 className="today-lead-headline">
        {t('pages.today.finished.title', { count: counts.approved + counts.rejected + counts.deferred })}
      </h2>}
      <p className="today-prose">
        {[
          counts.approved > 0 && t('pages.today.finished.approved', { count: counts.approved }),
          counts.rejected > 0 && t('pages.today.finished.rejected', { count: counts.rejected }),
          counts.deferred > 0 && t('pages.today.finished.deferred', { count: counts.deferred }),
        ].filter(Boolean).join(t('pages.today.finished.separator'))}
      </p>
      {!partial && !elsewhere && counts.approved > 0 && (
        <p className="today-prose today-receipt" data-testid="today-finished-approved-receipt">
          {t('pages.today.finished.approvedReceipt')}
        </p>
      )}
      <div className="today-actions">
        {deferredItems.length > 0 && (
          <Button
            type="button"
            onClick={() => setRequested(deferredItems[0])}
            disabled={!!reopening}
            aria-busy={!!reopening}
            className="today-begin min-h-11"
          >
            {reopening ? t('pages.today.reading') : t('pages.today.finished.reviewDeferred', { count: deferredItems.length })}
          </Button>
        )}
        <Link to="/activation" className="today-text-link">
          {t('pages.today.activePrinciples')}
        </Link>
      </div>
    </div>
  ) : null;

  const emptyBlock = queue.ordered.length === 0 && !partial && !elsewhere ? (
    <div data-testid="today-empty" className="today-calm">
      <h2 className="today-lead-headline">{t('pages.today.empty')}</h2>
      <div className="today-actions">
        <Link to="/activation" className="today-text-link">
          {t('pages.today.activePrinciples')}
        </Link>
      </div>
    </div>
  ) : null;

  return (
    <PageShell width="wide" className="today-spread today-folio">
      <header className="today-masthead">
        <h1>{t('pages.today.heading')}</h1>
        <time dateTime={localDateKey(result.generatedAt)}>{result.generatedAt.toLocaleDateString(i18n.language, {
          month: 'long', day: 'numeric', weekday: 'long',
        })}</time>
      </header>

      {/* What could not be read across the scope, before anything counted over it. */}
      {result.unread !== null && (
        <div className="today-unread mb-4">
          <ReadScopeNotice
            failed={result.unread.failed}
            read={{ ok: result.unread.ok, total: result.unread.total }}
            onRetry={() => { void retry(); }}
            catalog={catalog}
          />
        </div>
      )}

      {readStatus}

      <div className="today-editorial-spread">
        <div className="today-manuscript">
          {first ? (
            <>
              <TodayReading
                item={first}
                source={source}
                onOpenOriginal={() => openItem(first)}
                remainingAfter={Math.max(0, orderedRemaining.length - 1)}
                leftoverBehind={leftoverRemaining.filter(item => item.id !== first.id).length}
              />
              {progressLine}
              {session !== null && resumableIdList.length > 0 ? resumeAction : entryAction}
            </>
          ) : (
            <>
              {workbenchOnlyBlock}
              {progressLine}
              {finishedToday && counts !== null ? finishedBlock
                : session !== null && resumableIdList.length > 0 ? resumeAction
                  : queue.ordered.length === 0 ? emptyBlock
                    : entryAction}
            </>
          )}
        </div>
        <div className="today-plate-column">
          {/* Always present, in every scope: the plate and its thought are the day's centre. */}
          <DailyThoughtCard />
        </div>
      </div>

      {/* Correspondence strip: the component itself returns null on a single-workspace scope. */}
      <HostActivityRail />

      <footer className="today-colophon">
        {activeGuardCount !== null && activeGuardCount > 0 && calmReceiptVisible && (
          <p data-testid="today-active-guard-summary">
            {activeGuardCount === 1
              ? t('pages.today.activeGuardSummaryOne')
              : t('pages.today.activeGuardSummary', { count: activeGuardCount })}
          </p>
        )}
        <div className="today-colophon-rule-glance">
          <RuleGlance />
        </div>
        {readFailed && (
          <details className="today-unavailable-sources" data-testid="today-unavailable-sources">
            <summary>{t('pages.today.sources.missing')}</summary>
            <ul>
              {result.unavailable.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          </details>
        )}
        {(result.rulehostEscalationCandidates?.length ?? 0) > 0 && (
          <section className="today-colophon-intent" data-testid="today-intent-escalation-candidates">
            <ul className="today-intent-list">
              {result.rulehostEscalationCandidates?.map((candidate) => (
                <li key={(candidate.source?.workspaceRef ?? '') + candidate.lang + candidate.sectionKey} className="today-intent-item">
                  <span className="today-intent-dot" aria-hidden="true" />
                  <span>
                    {t('pages.today.intentEscalation.item', {
                      section: t(`pages.intent.sections.${candidate.sectionKey}`),
                      count: candidate.driftedCount,
                    })}
                  </span>
                  <a
                    href={candidate.source ? targetAddress(window.location.pathname, `#/intent?lang=${candidate.lang}`, candidate.source.workspaceRef) : `#/intent?lang=${candidate.lang}`}
                    className="today-text-link"
                  >
                    {candidate.source?.workspaceName ?? ''} {candidate.lang} {t('pages.today.intentEscalation.action')}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}
        <nav className="today-footer-links">
          <Link to={fullMaterialsPath()}>
            {t('pages.today.workbench')}
          </Link>
        </nav>
      </footer>
    </PageShell>
  );
}
