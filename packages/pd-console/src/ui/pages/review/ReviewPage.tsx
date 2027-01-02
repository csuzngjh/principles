/**
 * 审查卡 — one decision at a time.
 *
 * REVIEW_SESSION_SPEC §1: no sidebar, no filter, no overview. The card states
 * what happened, what PD suggests, why a decision is needed now, and offers
 * exactly two actions plus "先放着" (defer). Everything else opens in place.
 *
 * The route is display-only: decisions use the same approve/reject endpoints
 * the workbench already used, and "先放着" writes nothing to the server.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PageShell } from '../../components/layout/page-shell.js';
import { StatePanel } from '../../components/ui/state-panel.js';
import { approveApproval, fetchConfigSummary, fetchOwnerDecisionView, rejectApproval, resolveOwnerDecision } from '../../api.js';
import { TechnicalText } from './TechnicalText.js';
import { JudgmentContinuation } from '../reflection/JudgmentSheet.js';
import { loadReviewData, readReviewLock, type ReviewLoadResult } from './review-data.js';
import { findReviewItem, isTodayReview, reviewItemPath, splitReviewQueue, type ReviewItem } from './review-items.js';
import { SourceChip } from '../../components/scope/source-chip.js';
import { TARGET_READ_TIMEOUT_MS } from '../../utils/scope-read.js';
import {
  rememberReviewAction,
  writeLastCompletedAt,
  writeReviewSession,
} from './review-session.js';
import {
  deriveReviewNarrative,
  describeReviewActionError,
  reviewActionAvailability,
  type ReviewNarrative,
} from './review-narrative.js';

export interface ReviewPageProps {
  featureFlags?: Record<string, { enabled: boolean } | undefined>;
}

type ActionKind = 'approve' | 'reject' | 'defer';

type ReasonKey = 'wrong' | 'unclear' | 'wide' | 'other';

interface Feedback {
  kind: ActionKind;
  remaining: number;
  nextId: string | null;
}

// The recap remembers every parked item. During a second pass, later
// parked cards are still readable, without reopening one we just passed.
function progressAfter(currentId: string, order: readonly string[], fromToday: boolean,
  { session, wasDeferred }: ReturnType<typeof rememberReviewAction>) {
  const current = order.indexOf(currentId);
  const decided = new Set(session.decisions.map(entry => entry.id));
  const parked = new Set(session.skippedIds);
  const pending = (id: string, index: number) => !decided.has(id)
    && (!parked.has(id) || (fromToday && wasDeferred && index > current));
  const nextId = order.find((id, index) => index > current && pending(id, index)) ?? null;
  return { nextId, remaining: order.filter(pending).length };
}

export function ReviewPage({ featureFlags }: ReviewPageProps) {
  const { t, i18n } = useTranslation();
  const { id: rawId } = useParams<{ id: string }>();
  const id = rawId ?? '';
  const fromToday = isTodayReview(useLocation().state, id);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [result, setResult] = useState<ReviewLoadResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [reason, setReason] = useState<ReasonKey | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState<ActionKind | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [stale, setStale] = useState<{ nextId: string | null } | null>(null);

  const load = useCallback(async () => {
    setStatus('loading');
    setErrorMessage(null);
    try {
      const loaded = await loadReviewData({ t });
      if (loaded.fatal !== null) {
        setErrorMessage(loaded.fatal);
        setStatus('error');
        return;
      }
      setResult(loaded);
      setStatus('ready');
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('pages.review.loadError'));
      setStatus('error');
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  // The card is one record of one workspace: its lock is that workspace's own
  // (in the all-hosts scope the queue read cannot tell), and so is every
  // request it makes — the decision lands where the record is, never in a
  // workspace that happens to hold the same id.
  const queue = result !== null ? splitReviewQueue(result.items).ordered : [];
  const item = result !== null ? findReviewItem(result.items, id) : undefined;
  const itemSource = item?.source ?? null;
  const lockKey = itemSource === null ? null : `${itemSource.workspaceRef}|${itemSource.bindingRevision}`;
  // The optional guided review belongs to the approval's own workspace.
  // The startup config is only applicable to a true single-workspace instance.
  const briefKey = item?.approval && lockKey !== null ? `${item.id}|${lockKey}` : null;
  const [brief, setBrief] = useState<{ key: string; enabled: boolean } | null>(null);
  useEffect(() => {
    if (briefKey === null || itemSource === null) return;
    const controller = new AbortController();
    let settled = false;
    const finish = (enabled: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      setBrief({ key: briefKey, enabled });
    };
    // The optional reading style must not hide the original card forever.
    // Once it is visible, a late flag response must not take the Owner away.
    const timer = window.setTimeout(() => {
      finish(false);
      controller.abort();
    }, TARGET_READ_TIMEOUT_MS);
    void fetchConfigSummary(itemSource, controller.signal).then(response => {
      finish(response.success && response.data.features.some(f => f.id === 'owner_brief_generation' && f.enabled));
    }).catch(() => finish(false));
    return () => {
      settled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [briefKey]);
  const briefEnabled = itemSource === null ? featureFlags?.owner_brief_generation?.enabled === true
    : briefKey !== null && brief?.key === briefKey && brief.enabled;
  const [lock, setLock] = useState<{ key: string; reason: string | null } | null>(null);
  useEffect(() => {
    if (lockKey === null || itemSource === null) return;
    let current = true;
    void readReviewLock(itemSource, t).then((reason) => { if (current) setLock({ key: lockKey, reason }); });
    return () => { current = false; };
  }, [lockKey, t]);
  const lockedReason = lockKey === null
    ? (result?.lockedReason ?? null)
    : lock?.key === lockKey ? lock.reason : t('pages.focus.workbench.permissionsUnknown');

  // Loading is a static sentence; after 3s the Owner may move on instead of
  // waiting (REVIEW_SESSION_SPEC §1.7).
  useEffect(() => {
    if (status !== 'loading') { setSlow(false); return; }
    const timer = window.setTimeout(() => setSlow(true), 3000);
    return () => window.clearTimeout(timer);
  }, [status]);

  // Each card is a route change on this same component instance. Per-card
  // interaction state must reset with the id, otherwise the next card renders
  // the previous card's confirmation or stale branch and its action buttons
  // disappear. A `key={id}` remount would refetch the whole queue per card.
  useEffect(() => {
    setFeedback(null);
    setStale(null);
    setRejectOpen(false);
    setReason(null);
    setAcknowledged(false);
    setActionError(null);
    setBusy(null);
  }, [id]);

  const progress = (() => {
    const index = queue.findIndex((entry) => entry.id === id);
    return index >= 0 ? { index: index + 1, total: queue.length } : null;
  })();

  function commit(action: ActionKind, nextId: string | null, remaining: number): void {
    setFeedback({ kind: action, remaining, nextId });
  }

  function advance(action: ActionKind, target: ReviewItem): void {
    if (result === null) return;
    const order = queue.map((entry) => entry.id);
    const recorded = rememberReviewAction(action, target.id, order);
    const { nextId, remaining } = progressAfter(target.id, order, fromToday, recorded);
    if (nextId === null) {
      writeReviewSession({ ...recorded.session, currentIndex: order.length });
      writeLastCompletedAt();
    }
    commit(action, nextId, remaining);
  }

  async function approve(target: ReviewItem, acknowledgesPartial: boolean): Promise<void> {
    setBusy('approve');
    setActionError(null);
    try {
      if (target.kind === 'decision' && target.decision !== undefined) {
        const decision = target.decision;
        const requiresAcknowledgement = decision.review?.capability.acceptRequirement.kind === 'acknowledge_partial_evidence';
        const response = await resolveOwnerDecision(decision.taskId, {
          action: 'accept_current',
          reviewKey: decision.reviewKey,
          expectedRevisionEpoch: decision.expectedRevisionEpoch,
          expectedSourceRunId: decision.expectedSourceRunId,
          expectedSourceArtifactId: decision.expectedSourceArtifactId,
          expectedSourceArtifactHash: decision.expectedSourceArtifactHash,
          expectedEvidenceDigest: decision.expectedEvidenceDigest ?? '',
          ...(requiresAcknowledgement && acknowledgesPartial
            ? { acknowledgement: { kind: 'partial_evidence' as const, acknowledged: true as const } }
            : {}),
          ownerInstruction: null,
        }, target.source);
        if (!response.success) {
          if (response.error === 'stale_owner_decision' || response.error === 'already_resolved') {
            handleAlreadyHandled(target);
            return;
          }
          setActionError(describeReviewActionError(response.error, t, 'approve'));
          return;
        }
      } else if (target.kind === 'approval' && target.approval !== undefined) {
        const approvalId = target.approval.record.id;
        const response = await approveApproval(approvalId, undefined, { target: target.source });
        if (!response.success) {
          setActionError(describeReviewActionError(response.error, t, 'approve'));
          return;
        }
      }
      advance('approve', target);
    } catch (error) {
      setActionError(describeReviewActionError(error instanceof Error ? error.message : null, t, 'approve'));
    } finally {
      setBusy(null);
    }
  }

  async function reject(target: ReviewItem): Promise<void> {
    if (reason === null) return;
    setBusy('reject');
    setActionError(null);
    const reasonText = t(`pages.review.reason.${reason}`);
    try {
      if (target.kind === 'decision' && target.decision !== undefined) {
        const decision = target.decision;
        const response = await resolveOwnerDecision(decision.taskId, {
          action: 'reject_current',
          reviewKey: decision.reviewKey,
          expectedRevisionEpoch: decision.expectedRevisionEpoch,
          expectedSourceRunId: decision.expectedSourceRunId,
          expectedSourceArtifactId: decision.expectedSourceArtifactId,
          expectedSourceArtifactHash: decision.expectedSourceArtifactHash,
          expectedEvidenceDigest: decision.expectedEvidenceDigest ?? '',
          ownerInstruction: reasonText,
        }, target.source);
        if (!response.success) {
          if (response.error === 'stale_owner_decision' || response.error === 'already_resolved') {
            handleAlreadyHandled(target);
            return;
          }
          setActionError(describeReviewActionError(response.error, t, 'reject'));
          return;
        }
      } else if (target.kind === 'approval' && target.approval !== undefined) {
        const approvalId = target.approval.record.id;
        const response = await rejectApproval(approvalId, reasonText, { target: target.source });
        if (!response.success) {
          setActionError(describeReviewActionError(response.error, t, 'reject'));
          return;
        }
      }
      advance('reject', target);
    } catch (error) {
      setActionError(describeReviewActionError(error instanceof Error ? error.message : null, t, 'reject'));
    } finally {
      setBusy(null);
    }
  }

  function handleAlreadyHandled(target: ReviewItem): void {
    const order = queue.map((entry) => entry.id);
    const recorded = rememberReviewAction('defer', target.id, order);
    setStale({ nextId: progressAfter(target.id, order, fromToday, recorded).nextId });
  }

  function defer(target: ReviewItem): void {
    advance('defer', target);
  }

  // ── Loading ───────────────────────────────────────────────────────────────
  if (status === 'loading') {
    return (
      <PageShell width="reading">
        <p className="mt-10 text-body text-ink-3" data-testid="review-loading">{t('pages.review.loading')}</p>
        {slow && (
          <Link to="/focus" className="mt-4 inline-block text-body text-gov underline underline-offset-4">
            {t('pages.review.backToday')}
          </Link>
        )}
      </PageShell>
    );
  }

  if (status === 'error' || result === null) {
    return (
      <PageShell width="reading">
        <StatePanel
          kind="unreachable"
          title={t('pages.review.loadError')}
          technical={errorMessage ?? undefined}
          action={{ label: t('common.retry'), onClick: () => { void load(); } }}
          secondaryAction={{ label: t('pages.review.defer'), to: '/focus' }}
          testId="review-error-state"
        />
      </PageShell>
    );
  }

  // ── Handled elsewhere while this card was open ────────────────────────────
  if (stale !== null) {
    return (
      <PageShell width="reading">
        <div className="mt-10" data-testid="review-stale">
          <p className="text-body leading-relaxed text-ink">{t('pages.review.alreadyHandled')}</p>
          <div className="mt-6 flex flex-wrap items-center gap-5">
            {stale.nextId !== null && (
              <Link to={reviewItemPath(findReviewItem(queue, stale.nextId))}
                state={fromToday ? { todayReviewId: stale.nextId } : null} className="text-body text-gov underline underline-offset-4">
                {t('pages.review.nextOne')}
              </Link>
            )}
            <Link to="/focus" className="text-body text-ink-3 underline underline-offset-4">
              {t('pages.review.backToday')}
            </Link>
          </div>
        </div>
      </PageShell>
    );
  }

  // ── Already handled / missing ─────────────────────────────────────────────
  if (item === undefined) {
    const next = queue[0];
    return (
      <PageShell width="reading">
        <div className="mt-10" data-testid="review-missing">
          <p className="text-body leading-relaxed text-ink">{t('pages.review.alreadyHandled')}</p>
          <div className="mt-6 flex flex-wrap items-center gap-5">
            {next !== undefined && (
              <Link to={reviewItemPath(next)} state={fromToday ? { todayReviewId: next.id } : null}
                className="text-body text-gov underline underline-offset-4">
                {t('pages.review.nextOne')}
              </Link>
            )}
            <Link to="/focus" className="text-body text-ink-3 underline underline-offset-4">
              {t('pages.review.backToday')}
            </Link>
          </div>
        </div>
      </PageShell>
    );
  }

  // A saved link can skip Today. Prompt replacements need the exact version
  // and explicit intent check; keep blocked cards' explanations and exits.
  const approval = item.approval;
  if (approval && briefKey !== null && brief?.key !== briefKey && !approval.record.approveBlock && !approval.group.principleId.startsWith('unlinked:')) {
    return <PageShell width="reading"><p className="mt-10 text-body text-ink-3" data-testid="review-loading">{t('pages.review.loading')}</p><Link to="/focus" className="mt-4 inline-block text-body text-gov underline underline-offset-4">{t('pages.review.backToday')}</Link></PageShell>;
  }
  if (approval && briefEnabled && !approval.record.approveBlock && !approval.group.principleId.startsWith('unlinked:')) {
    const workspace = item.source === null ? '' : '&workspaceRef=' + encodeURIComponent(item.source.workspaceRef);
    return <Navigate replace to={'/workbench?review=' + encodeURIComponent('approval:' + approval.record.id) + workspace} state={fromToday ? {todayReviewId:id} : null} />;
  }
  if (approval?.record.channel === 'prompt' && !approval.record.approveBlock
    && (approval.group.revisionReview || approval.group.revisionReviewUnavailable || approval.record.revisionReviewUnavailable)) {
    return <Navigate replace to={reviewItemPath(item)} state={fromToday ? { todayReviewId: id } : null} />;
  }

  return (
    <ReviewCard
      item={item}
      progress={progress}
      lockedReason={lockedReason}
      feedback={feedback}
      nextAfterDecision={feedback?.nextId ? reviewItemPath(findReviewItem(result.items, feedback.nextId)) : undefined}
      nextState={fromToday && feedback?.nextId ? { todayReviewId: feedback.nextId } : undefined}
      busy={busy}
      actionError={actionError}
      rejectOpen={rejectOpen}
      reason={reason}
      acknowledged={acknowledged}
      onReason={(next) => setReason(next)}
      onAcknowledged={setAcknowledged}
      onOpenReject={() => { setRejectOpen(true); setActionError(null); }}
      onCloseReject={() => { setRejectOpen(false); setReason(null); }}
      onApprove={() => { void approve(item, acknowledged); }}
      onConfirmReject={() => { void reject(item); }}
      onDefer={() => defer(item)}
      language={i18n.language}
      t={t}
    />
  );
}

/**
 * P1 (PR #2663 final): the server refuses a V2 whose overall `conflictStatus`
 * contradicts its own `conflicts[]`, or whose conflict target cannot be located.
 * Neither can be repaired by an Owner decision, so the Owner needs the extra
 * "why" sentence instead of the raw machine reason. Legacy `unclassified_conflict`
 * stays matched for already-persisted reasons.
 */
function needsContractIntegrityHint(reason: string): boolean {
  return reason.startsWith('conflict_status_mismatch')
    || reason.startsWith('unlocatable_conflict')
    || reason.startsWith('unclassified_conflict');
}

function ReviewCard(props: {
  item: ReviewItem;
  progress: { index: number; total: number } | null;
  lockedReason: string | null;
  feedback: Feedback | null;
  nextAfterDecision?: string;
  nextState?: { todayReviewId: string };
  busy: ActionKind | null;
  actionError: string | null;
  rejectOpen: boolean;
  reason: ReasonKey | null;
  acknowledged: boolean;
  onReason: (reason: ReasonKey) => void;
  onAcknowledged: (value: boolean) => void;
  onOpenReject: () => void;
  onCloseReject: () => void;
  onApprove: () => void;
  onConfirmReject: () => void;
  onDefer: () => void;
  language: string;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const {
    item, progress, lockedReason, feedback, nextAfterDecision, nextState, busy, actionError, rejectOpen, reason,
    acknowledged, onReason, onAcknowledged, onOpenReject, onCloseReject,
    onApprove, onConfirmReject, onDefer, language, t,
  } = props;
  const narrative: ReviewNarrative = deriveReviewNarrative(item, t, language);
  const decision = item.decision;
  const acceptRequirement = decision?.review?.capability.acceptRequirement;
  const allowedActions = decision?.allowedActions ?? [];
  const acceptForbidden = decision !== undefined
    ? !allowedActions.includes('accept_current') || acceptRequirement?.kind === 'forbidden'
    : false;
  const requiresAcknowledgement = acceptRequirement?.kind === 'acknowledge_partial_evidence';
  // Server-proven fence for THIS record: when the approve precheck refuses it,
  // offering the button guarantees the dead end the Owner just reported. The
  // card explains the exit instead; reject remains available and the record
  // stays visible as real history.
  //
  // P2-1: the fence is NOT prompt-specific. `ApprovalsGroupedConsoleModel`
  // attaches `approveBlock` to every pending channel (prompt / code_tool_hook /
  // defer_archive) because `SqliteApprovalStore.approve()` refuses those writes
  // on every channel. Reading it only for `prompt` showed a working approve
  // button for records the server rejects.
  const approveBlock = item.approval?.record.approveBlock;
  const { approveDisabled, rejectDisabled } = reviewActionAvailability({
    narrative,
    lockedReason,
    acceptForbidden,
    requiresAcknowledgement,
    acknowledged,
    approveBlocked: approveBlock !== undefined,
  });
  const lockedCopy = lockedReason ?? (acceptForbidden ? t('pages.review.acceptBlocked') : null);
  const approval = item.approval;
  const channel = approval?.record.channel;
  const title = !narrative.textMissing && narrative.heading.endsWith('…')
    && narrative.advice.startsWith(narrative.heading.slice(0, -1))
    ? narrative.advice : narrative.heading;
  const decisionConsequence = channel === 'code_tool_hook'
    ? t('pages.focus.workbench.ruleConsequence')
    : channel === 'defer_archive'
      ? t('pages.review.execution.archive1')
      : channel === 'prompt'
        ? t('pages.focus.workbench.promptConsequence')
        : narrative.impact;
  // The incident view is an ADDITION to the raw evidence, never a replacement:
  // its request can be in flight, fail, or find no matching subject, and the
  // first frame must not claim the proposal's event is unreadable.
  type IncidentState =
    | { status: 'loading' }
    | { status: 'failed' }
    | { status: 'mismatch' }
    | { status: 'absent' }
    | { status: 'known'; incident: string };
  const [incidentState, setIncidentState] = useState<{ itemId: string; artifactId: string; state: IncidentState } | null>(null);
  const principleId = approval?.group.principleId;
  const recordId = approval?.record.id;
  const recordArtifactId = approval?.record.artifactId;
  const recordChannel = approval?.record.channel;

  useEffect(() => {
    if (principleId === undefined || recordId === undefined || recordArtifactId === undefined
      || recordChannel === undefined || narrative.sourceUnlinked) return;
    let current = true;
    const settle = (state: IncidentState) => {
      if (current) setIncidentState({ itemId: item.id, artifactId: recordArtifactId, state });
    };
    setIncidentState({ itemId: item.id, artifactId: recordArtifactId, state: { status: 'loading' } });
    void fetchOwnerDecisionView(principleId, item.source).then((result) => {
      if (!current) return;
      if (!result.success) {
        settle({ status: 'failed' });
        return;
      }
      const view = result.data;
      const matches = view.decisionSubjects.some((subject) =>
        subject.key === recordId && subject.channel === recordChannel
        && subject.revisionArtifactId.status === 'known'
        && subject.revisionArtifactId.value === recordArtifactId
      );
      if (!matches) { settle({ status: 'mismatch' }); return; }
      if (view.incidentSummary.status !== 'known' || !view.incidentSummary.value.some(entry => entry.text.trim())) {
        settle({ status: 'absent' });
        return;
      }
      settle({ status: 'known', incident: view.incidentSummary.value.map((entry) => entry.text).join('\n\n') });
    });
    return () => { current = false; };
    // Depend on the record identity, not the approval object: the page rebuilds
    // that object every render, which used to re-issue one request per card.
  }, [item.id, principleId, recordId, recordArtifactId, recordChannel, narrative.sourceUnlinked]);
  const incident = incidentState?.itemId === item.id && incidentState.artifactId === recordArtifactId
    ? incidentState.state
    : null;

  return (
    <PageShell width="reading" className="review-spread">
      <header className="mb-6 flex max-w-[664px] flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <Link to="/focus" className="text-body text-gov underline underline-offset-4" data-testid="review-back">
          {t('pages.review.back')}
        </Link>
        {progress !== null && (
          <span className="text-caption text-ink-4 tabular-nums" data-testid="review-progress">
            {t('pages.review.progress', { index: progress.index, total: progress.total })}
          </span>
        )}
      </header>
      {item.source !== null && (
        <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="review-source">
          {/* Which workspace this record is a record of — always named on a card, it is what a decision lands in. */}
          <span className="font-mono text-[13px] font-medium text-ink">{item.source.workspaceName}</span>
          <SourceChip source={item.source} />
        </div>
      )}

      <article className="review-columns [overflow-wrap:anywhere]" data-testid="review-card" data-review-id={item.id}>
        <div className="min-w-0">
          <h1 className="text-display font-semibold tracking-tight text-ink" data-testid="review-title">
            {title}
          </h1>
          <div className="space-y-2 text-reading text-ink [&>p:first-child]:mt-4" data-testid="review-narrative">
            {narrative.advice !== title && !narrative.textMissing && <p><TechnicalText text={narrative.advice} /></p>}
            {narrative.happenedFull !== t('pages.review.fallback.happened') && <p className="text-ink-2"><TechnicalText text={narrative.happened} /></p>}
            {item.approval?.group.revisionReview !== undefined && <p className="text-ink-2">{narrative.whyNow}</p>}
          </div>
          <p className="mt-4 text-body text-ink-2" data-testid="review-impact">
            {decisionConsequence}
          </p>

          {narrative.textMissing && (
            <p className="mt-4 text-body leading-relaxed text-ink-3" data-testid="review-text-missing">
              {t('pages.review.textMissing')}
            </p>
          )}

          {narrative.sourceUnlinked && (
            <p className="mt-4 text-body leading-relaxed text-ink-3" data-testid="review-source-unlinked">
              {t('pages.focus.workbench.sourceUnlinked')}
            </p>
          )}

          {approveBlock !== undefined && (
            <div data-testid="review-approve-blocked">
              <p className="mt-4 text-body leading-relaxed text-ink-3">
                {t(`pages.review.approveBlocked.${approveBlock.code}`)}
              </p>
              {/* PRI-1238 / SPEC §11.9: the Owner must see the SPECIFIC conflict
                  target, never a vague red label. Targets come from the
                  server's per-record strategicConflict projection — the UI
                  never re-classifies. */}
              {(() => {
                const conflict = item.approval?.record.strategicConflict;
                if (conflict === undefined || conflict.conflicts.length === 0) return null;
                // gate refs are snake_case; the wizard labels are camelCase.
                const REF_TO_LABEL: Record<string, string> = {
                  why: 'why',
                  desired_outcome: 'desiredOutcome',
                  non_negotiables: 'nonNegotiables',
                  stop_escalation: 'stopEscalation',
                  current_strategic_focus: 'currentStrategicFocus',
                };
                const unresolvable = conflict.conflicts.some(
                  (c) => c.status === 'confirmed'
                    && (c.against === 'core_principle' || c.ref === 'non_negotiables' || c.ref === 'stop_escalation'),
                );
                return (
                  <div className="mt-2" data-testid="review-conflict-targets">
                    <p className="text-body leading-relaxed text-ink-3">
                      {t('pages.review.approveBlocked.conflictTargetTitle')}
                    </p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-5 marker:text-ink-4 text-body leading-relaxed text-ink-3">
                      {conflict.conflicts.map((c, index) => (
                        <li key={`${c.against}:${c.ref}:${index}`} data-testid="review-conflict-target">
                          {c.against === 'owner_intent'
                            ? t(`pages.intent.wizard.stepLabels.${REF_TO_LABEL[c.ref] ?? c.ref}`)
                            : `${t('pages.review.approveBlocked.corePrincipleTarget')} ${c.ref}`}
                        </li>
                      ))}
                    </ul>
                    {/* Boundaries and core principles are NOT trade-offs: a
                        confirm_drift decision cannot lift them. Only CONFIRMED
                        conflicts block (the gate ignores potential ones), so a
                        potential boundary entry must not claim unresolvability
                        (CodeRabbit PR #2684 review). */}
                    {unresolvable && (
                      <p className="mt-1.5 text-body leading-relaxed text-ink-3" data-testid="review-approve-blocked-unresolvable">
                        {t('pages.review.approveBlocked.unresolvableHint')}
                      </p>
                    )}
                  </div>
                );
              })()}
              {/* The server reason stays machine-readable for audit; the Owner
                  additionally needs to know WHY no decision can fix it. Raw
                  internal strings are never rendered. */}
              {needsContractIntegrityHint(approveBlock.reason) && (
                <p className="mt-2 text-body leading-relaxed text-ink-3" data-testid="review-approve-blocked-integrity">
                  {t('pages.review.approveBlocked.integrityConflict')}
                </p>
              )}
              {approveBlock.code === 'route_unconfirmed' && (
                <p className="mt-2.5 text-body">
                  <Link
                    to="/workbench"
                    data-testid="review-approve-blocked-action"
                    className="text-gov underline underline-offset-4 hover:text-gov-2"
                  >
                    {t('pages.review.approveBlocked.goWorkbenchAction')}
                  </Link>
                </p>
              )}
              {approveBlock.code === 'strategic_conflict_unconfirmed' && (
                <p className="mt-2.5 text-body">
                  <Link
                    to="/intent"
                    data-testid="review-approve-blocked-action"
                    className="text-gov underline underline-offset-4 hover:text-gov-2"
                  >
                    {t('pages.review.approveBlocked.goIntentAction')}
                  </Link>
                </p>
              )}
            </div>
          )}
        </div>

        <details key={item.id} open className="review-evidence min-w-0" data-testid="review-evidence">
          <summary className="cursor-pointer text-subtitle font-semibold text-ink">{t('pages.review.evidence')}</summary>
          <div className="mt-3 space-y-2 text-body leading-relaxed text-ink-2">
            {narrative.evidence.length === 0 ? (
              <p>{narrative.evidenceInsufficient ? t('pages.review.evidenceInsufficient') : t('pages.review.evidenceEmpty')}</p>
            ) : (
              <ul className="list-disc space-y-1 pl-5 marker:text-ink-4">
                {narrative.evidence.map((line) => <li key={line}>{line}</li>)}
              </ul>
            )}
            {narrative.evidenceMore > 0 && (
              <p className="text-ink-3">{t('pages.review.evidenceMore', { count: narrative.evidenceMore })}</p>
            )}
            {narrative.evidenceInsufficient && narrative.evidence.length > 0 && (
              <p className="text-ink-3">{t('pages.review.evidenceInsufficient')}</p>
            )}
            {approval !== undefined && !narrative.sourceUnlinked && incident !== null && (
              incident.status === 'loading' ? (
                <p className="text-ink-3" data-testid="review-incident-loading">{t('pages.review.incidentLoading')}</p>
              ) : incident.status === 'failed' ? (
                <p className="text-ink-3" data-testid="review-incident-unavailable">{t('pages.review.incidentUnavailable')}</p>
              ) : incident.status === 'mismatch' || incident.status === 'absent' ? (
                <p role="status">{t(incident.status === 'mismatch' ? 'pages.judgment.gap.subject' : 'pages.judgment.gap.source')}</p>
              ) : incident.status === 'known' ? (
                <p className="whitespace-pre-wrap" data-testid="review-incident"><TechnicalText text={incident.incident} /></p>
              ) : null
            )}
            {(narrative.happenedFull !== narrative.happened || narrative.adviceFull !== narrative.advice) && (
              <details>
                <summary className="cursor-pointer text-gov underline underline-offset-4">{t('pages.review.fullText')}</summary>
                <div className="mt-2 space-y-1 text-ink-3">
                  {narrative.happenedFull !== narrative.happened && <p><TechnicalText text={narrative.happenedFull} /></p>}
                  {narrative.adviceFull !== narrative.advice && <p><TechnicalText text={narrative.adviceFull} /></p>}
                </div>
              </details>
            )}
          </div>
        </details>

        <div className="min-w-0">
          <div className="space-y-2 text-body">
            <details className="group" data-testid="review-execution">
              <summary className="cursor-pointer text-gov underline underline-offset-4">{t('pages.review.executionTitle')}</summary>
              <div className="mt-2 space-y-1 text-body leading-relaxed text-ink-2">
                {narrative.execution.map((line) => <p key={line}>{line}</p>)}
              </div>
            </details>

            <details data-testid="review-technical">
              <summary className="cursor-pointer text-gov underline underline-offset-4">{t('pages.review.technicalTitle')}</summary>
              <TechnicalRows narrative={narrative} t={t} />
            </details>
          </div>

          <div className="mt-6 border-t border-line pt-4" data-testid="review-actions">
            {feedback !== null ? (
              <div>
              <p className="text-body text-ink" role="status" data-testid="review-feedback">
                {feedback.kind === 'approve'
                  ? t('pages.review.approved', { count: feedback.remaining })
                  : feedback.kind === 'reject'
                    ? t('pages.review.rejected', { count: feedback.remaining })
                    : t('pages.review.deferred', { count: feedback.remaining })}
              </p>
              {feedback.kind === 'approve' && (
                <p className="mt-2 text-body">
                  <Link
                    to="/activation"
                    data-testid="review-feedback-activation-link"
                    className="text-gov underline underline-offset-4 hover:text-gov-2"
                  >
                    {t('pages.review.viewActivationAction')}
                  </Link>
                </p>
              )}
              {/* Back must not reopen a finished decision from this reader's cached queue. */}
              <JudgmentContinuation next={nextAfterDecision} nextState={nextState} replaceNext={feedback.kind !== 'defer'} />
              </div>
            ) : rejectOpen ? (
              <div data-testid="review-reject-panel">
                <fieldset disabled={busy !== null}>
                  <legend className="text-body font-medium text-ink">{t('pages.review.rejectTitle')}</legend>
                  <div className="mt-3 space-y-2">
                    {(['wrong', 'unclear', 'wide', 'other'] as const).map((key) => (
                      <label key={key} className="flex items-center gap-2 text-body text-ink-2">
                        <input
                          type="radio"
                          name="review-reject-reason"
                          value={key}
                          checked={reason === key}
                          onChange={() => onReason(key)}
                        />
                        {t(`pages.review.reason.${key}`)}
                      </label>
                    ))}
                  </div>
                  <div className="mt-5 flex flex-wrap items-center gap-5">
                    <button
                      type="button"
                      data-testid="review-confirm-reject"
                      disabled={reason === null || busy !== null}
                      onClick={onConfirmReject}
                      className="inline-flex min-h-8 items-center rounded-[4px] border border-gov bg-gov px-3 py-1.5 text-body text-paper hover:bg-gov-2 disabled:opacity-50"
                    >
                      {busy === 'reject' ? t('pages.review.processing') : t('pages.review.confirmReject')}
                    </button>
                    <button type="button" onClick={onCloseReject} className="text-body text-gov underline underline-offset-4">
                      {t('pages.review.thinkAgain')}
                    </button>
                  </div>
                </fieldset>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-4">
                  <button
                    type="button"
                    data-testid="review-approve"
                    disabled={approveDisabled || busy !== null || incident?.status === 'mismatch'}
                    onClick={onApprove}
                    className="inline-flex min-h-11 items-center rounded-md border border-gov bg-gov px-4 py-2 text-body text-paper hover:bg-gov-2 disabled:opacity-50"
                  >
                    {busy === 'approve' ? t('pages.review.processing') : t('pages.review.approve')}
                  </button>
                  <button
                    type="button"
                    data-testid="review-reject"
                    disabled={rejectDisabled || busy !== null}
                    onClick={onOpenReject}
                    className="inline-flex min-h-11 items-center rounded-md border border-line-2 bg-paper px-4 py-2 text-body text-ink hover:border-ink-3 disabled:opacity-50"
                  >
                    {t('pages.review.reject')}
                  </button>
                  <button
                    type="button"
                    data-testid="review-defer"
                    disabled={busy !== null}
                    onClick={onDefer}
                    className="ml-auto min-h-11 text-body text-ink-3 underline underline-offset-4 hover:text-ink"
                  >
                    {t('pages.review.defer')}
                  </button>
                </div>

                {requiresAcknowledgement && (
                  <label className="mt-4 flex items-start gap-2 text-body text-ink-2">
                    <input
                      type="checkbox"
                      data-testid="review-acknowledge-partial"
                      checked={acknowledged}
                      onChange={(event) => onAcknowledged(event.target.checked)}
                      className="mt-1"
                    />
                    {t('pages.review.acknowledgePartial')}
                  </label>
                )}

                {lockedCopy !== null && (
                  <p className="mt-3 text-body leading-relaxed text-ink-3" role="alert" data-testid="review-locked">
                    {lockedCopy}
                    {lockedReason !== null && (
                      <Link to="/settings" className="ml-2 text-gov underline underline-offset-4">
                        {t('pages.review.goSettings')}
                      </Link>
                    )}
                  </p>
                )}

              </>
            )}

            {actionError !== null && (
              <p className="mt-4 text-body leading-relaxed text-danger" role="alert" data-testid="review-action-error">
                {actionError}
              </p>
            )}
          </div>
        </div>
      </article>
    </PageShell>
  );
}

function TechnicalRows({ narrative, t }: { narrative: ReviewNarrative; t: (key: string) => string }) {
  const [copied, setCopied] = useState(false);
  const text = narrative.technical.map((row) => `${row.label}: ${row.value}`).join('\n');
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (non-HTTPS): the values stay selectable below.
    }
  }
  return (
    <div className="mt-2">
      <dl className="space-y-1 font-mono text-caption leading-relaxed text-ink-4">
        {narrative.technical.map((row) => (
          <div key={row.label} className="flex gap-2">
            <dt className="shrink-0">{row.label}</dt>
            <dd className="min-w-0 break-all">{row.value}</dd>
          </div>
        ))}
      </dl>
      <button type="button" onClick={() => { void copy(); }} className="mt-3 text-caption text-gov underline underline-offset-4">
        {copied ? t('common.copied') : t('pages.review.copyTechnical')}
      </button>
    </div>
  );
}
