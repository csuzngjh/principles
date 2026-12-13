import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { fetchApprovalsGrouped, fetchEvidenceChain, fetchGovernanceExperience, fetchOwnerDecisionView,
  fetchPrincipleDetail, fetchApprovalReview, fetchAssistantTurn, fetchPainPerceptionConfig } from '../../api.js';
import type { EvidenceChainRecordData, AssistantTurnData } from '../../utils/validators/evidence-chain.js';
import { truncateByCodePoints } from '../../utils/reading-layout.js';
import { isObject } from '../../utils/validators/primitives.js';
import { readReviewSession, isSessionForToday } from '../review/review-session.js';
import { ApprovalSubjectReading } from '../focus/ApprovalSubjectReading.js';
import { readReflectionReview, reflectionReviewMatches, reflectionReviewTarget } from '../focus/reflection-review.js';
import { noReflectionReason, reflectionChoices, isEpisodeSource, sourceKey, exactPrompt, reflectionActions, exactSubject, ownerReady } from './reflection-source.js';

export function isReflectionPath({ pathname, search }: { pathname: string; search: string }) {
  return pathname === '/reflection' || (pathname === '/workbench' && new URLSearchParams(search).getAll('from').includes('reflection'));
}

// The URL is never sufficient to enable a decision. It must refer to the
// subject read on the previous screen, the same source, and the same revision.
async function loadReflection(location: ReturnType<typeof useLocation>) {
  const { search, state, pathname } = location;
  const deciding = pathname === '/workbench';
  const pinned = deciding ? readReflectionReview(search, state) : undefined;
  const params = new URLSearchParams(search);
  if (deciding && (!pinned || params.getAll('review').length !== 1 || params.get('review') !== 'approval:' + pinned.approvalId
    || !isObject(state) || typeof state.source !== 'string')) return { kind: 'changed' } as const;
  const [queue, chain, identity] = await Promise.all([fetchApprovalsGrouped(), fetchEvidenceChain(), fetchGovernanceExperience()]);
  if (!queue.success || !chain.success) return { kind: 'unavailable' } as const;
  const session = readReviewSession();
  const choices = reflectionChoices(queue.data, chain.data.records, isSessionForToday(session) ? session.skippedIds : []);
  const selected = pinned?.approvalId ?? (isObject(state) && typeof state.item === 'string' ? state.item : undefined);
  const idx = selected ? choices.findIndex(entry => entry.record.id === selected) : 0;
  const choice = choices[idx];
  if (!choice) return { kind: selected ? 'changed' : noReflectionReason(queue.data, chain.data.degradedReason) } as const;
  const { group, record, episode, held } = choice;
  if (choices.filter(entry => entry.record.id === record.id).length !== 1) return { kind: 'changed' } as const;
  const links = { previous: choices[idx - 1]?.record.id, next: choices[idx + 1]?.record.id };
  if (!episode) return { kind: chain.data.degradedReason?.trim() ? 'unavailable' : 'missing', ...links } as const;
  if (deciding && state.source !== sourceKey(episode)) return { kind: 'changed' } as const;
  const [detail, candidate, view] = await Promise.all([fetchPrincipleDetail(group.principleId),
    fetchApprovalReview(record.id), fetchOwnerDecisionView(group.principleId)]);
  if (!detail.success || !candidate.success || !view.success) return { kind: 'unavailable', ...links } as const;
  if (!isEpisodeSource(detail.data, episode)) return { kind: 'missing', ...links } as const;
  if (!exactPrompt(candidate.data, record) || !exactSubject(view.data, group.principleId, record.id, record.artifactId)
    || !reflectionReviewMatches(pinned, record.id, record.artifactId, candidate.data.expectedReview)) return { kind: 'changed' } as const;
  const actions = reflectionActions(view.data, group.principleId, record.id, record.artifactId);
  const permitted = identity.success && ownerReady(identity.data)
    ? actions.filter(action => action === 'reject' || (action === 'approve' && !record.approveBlock))
    : [];
  const canDecide = permitted.length > 0;
  return {
    kind: 'ready', ...links, group, record, episode, held, canDecide, deciding, permitted,
    injection: queue.data.promptInjection,
    material: candidate.data.material, target: reflectionReviewTarget(candidate.data.expectedReview),
  } as const;
}

type Reading = Awaited<ReturnType<typeof loadReflection>>;

// Assistant output can contain private content. Fetch it only on demand, and
// never pair a same-numbered turn from another session with this correction.
async function readReply(row: EvidenceChainRecordData) {
  const id = row.correctionEvidence?.referencesAssistantTurnId;
  const session = row.correctionEvidence?.sessionId;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || !session?.trim()) return null;
  if (row.hostKind === 'codex' || row.hostKind === 'workbuddy') {
    const config = await fetchPainPerceptionConfig();
    const host = config.success ? config.data.hosts[row.hostKind] : null;
    if (host?.consentDecision !== 'granted' || host.consentState !== 'granted') return null;
  } else if (row.hostKind !== 'openclaw') return null;
  const result = await fetchAssistantTurn(id, session);
  return result.success && result.data.id === id && result.data.sessionId === session && result.data.text.trim()
    ? result.data : null;
}

function Reply({ row }: { row: EvidenceChainRecordData }) {
  const { t } = useTranslation();
  const [reply, setReply] = useState<AssistantTurnData | null | undefined>();
  useEffect(() => {
    let current = true;
    void readReply(row).then(value => { if (current) setReply(value); }, () => { if (current) setReply(null); });
    return () => { current = false; };
  }, [row]);
  if (!reply) return <p role="status">{t(reply === undefined ? 'common.loading' : 'pages.reflection.noReply')}</p>;
  return <div data-testid="reflection-reply">
    <p className="mb-2 text-caption text-ink-3">{t(reply.textSource === 'raw' ? 'pages.reflection.raw' : 'pages.reflection.sanitized')}</p>
    <p className="whitespace-pre-wrap text-ink-2">{reply.text}</p>
  </div>;
}

const QUOTE_LENGTH = 200;
function Excerpt({ text }: { text: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const clipped = truncateByCodePoints(text, QUOTE_LENGTH);
  return <>
    <blockquote className="reflection-quote">{open ? text : clipped}</blockquote>
    {clipped !== text && <button type="button" className="reflection-link" aria-expanded={open} onClick={() => setOpen(!open)}>
      {t(open ? 'pages.reflection.collapse' : 'pages.reflection.expand')}
    </button>}
  </>;
}

function Incident({ row }: { row: EvidenceChainRecordData }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const correction = row.correctionEvidence!;
  const date = new Date(correction.occurredAt || row.observedAt);
  const time = Number.isNaN(date.getTime()) ? null : date.toLocaleString(i18n.language, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return <section className="reflection-incident" data-testid="reflection-incident">
    <div className="text-body text-ink-3">{t('pages.ingestionStatus.host.' + row.hostKind)}
      {time && <> · <time dateTime={date.toISOString()}>{time}</time></>}
    </div>
    <h2 className="mt-6 mb-3 text-body font-medium text-gov">{t(correction.ownerManual ? 'pages.reflection.you' : 'pages.reflection.record')}</h2>
    <Excerpt text={correction.text} />
    {correction.sessionId && correction.referencesAssistantTurnId !== undefined && (
      <details className="mt-3 text-body leading-relaxed" onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="reflection-link">{t('pages.reflection.readReply')}</summary>
        {open && <Reply row={row} />}
      </details>
    )}
  </section>;
}

function ReflectionReading({ reading, onResolved }: { reading: Extract<Reading, { kind: 'ready' }>; onResolved: () => void }) {
  const { t } = useTranslation();
  const location = useLocation();
  const { group, record, target, episode, canDecide, deciding, held, injection } = reading;
  // This window can stay open all day. Re-read the binding and permission
  // immediately before writing; the server still guards the exact version.
  async function recheck(action: 'approve' | 'reject') {
    const latest = await loadReflection(location);
    if (latest.kind !== 'ready' || !latest.deciding || !latest.permitted.includes(action)) return false;
    // An explicit correction can itself be amended or redacted. Compare in
    // memory only; never store its text in history, local storage or a URL.
    if (latest.episode.correctionEvidence?.text !== episode.correctionEvidence?.text
      || latest.episode.correctionEvidence?.sessionId !== episode.correctionEvidence?.sessionId
      || latest.episode.correctionEvidence?.ownerManual !== episode.correctionEvidence?.ownerManual
      || latest.episode.correctionEvidence?.referencesAssistantTurnId !== episode.correctionEvidence?.referencesAssistantTurnId
      || latest.episode.correctionEvidence?.occurredAt !== episode.correctionEvidence?.occurredAt) return false;
    if (action === 'reject') return true;
    return !latest.record.revisionReviewUnavailable && !latest.group.revisionReviewUnavailable
      && !latest.record.strategicConflict?.blockCode
      && latest.group.revisionReview?.artifactDigest === group.revisionReview?.artifactDigest
      && latest.group.revisionReview?.artifactId === group.revisionReview?.artifactId
      && latest.group.revisionReview?.oldStatement === group.revisionReview?.oldStatement
      && latest.group.revisionReview?.newStatement === group.revisionReview?.newStatement;
  }
  const oneRevision = new Set(group.records.filter(item => item.status === 'pending').map(item => item.artifactId)).size === 1;
  return <>
    <Incident row={episode} />
    {!deciding || !canDecide ? <section className="border-t border-line pt-7">
      <h2 className="text-body font-medium text-gov">
        {t(group.revisionReview?.artifactId === record.artifactId ? 'pages.reflection.newWording' : 'pages.reflection.proposal')}
      </h2>
      <p className="mt-3 whitespace-pre-wrap text-reading leading-[1.85]">{reading.material.exactBody?.text}</p>
      {held && <p className="mt-4 text-body text-ink-3">{t('pages.reflection.held')}</p>}
      {canDecide && target
        ? <Link className="reflection-primary" data-testid="reflection-open" to={target.to}
            state={{ ...target.state, source: sourceKey(episode) }}>{t('pages.reflection.readVersion')}</Link>
        : <p role="status" data-testid="reflection-readonly" className="mt-6 text-body text-ink-3">{t('pages.reflection.readOnly')}</p>}
    </section> : <ApprovalSubjectReading principleId={group.principleId} approvalId={record.id}
      artifactId={record.artifactId} channel={record.channel} showPrincipleLink={false}
      visibleOwnerQuote={episode.correctionEvidence?.ownerManual
        && truncateByCodePoints(episode.correctionEvidence.text, QUOTE_LENGTH) === episode.correctionEvidence.text
        ? episode.correctionEvidence.text : undefined}
      onResolved={onResolved} reflectionCheck={recheck} reflectionBlock={record.approveBlock}
      revisionReview={oneRevision ? group.revisionReview : undefined}
      revisionReviewUnavailable={record.revisionReviewUnavailable === true || group.revisionReviewUnavailable === true
        || (!oneRevision && group.revisionReview !== undefined)}
      strategicConflict={record.strategicConflict} promptInjection={injection}
      budgetNotice={injection?.truncated ? t('pages.reflection.capacity') : undefined} />}
  </>;
}

export function ReflectionPage() {
  const location = useLocation();
  const { t } = useTranslation();
  const [reading, setReading] = useState<Reading | null>(null);
  const [retry, setRetry] = useState(0);
  const [resolved, setResolved] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [location.key]);
  const deciding = location.pathname === '/workbench';
  const returnToItem = deciding && !resolved;
  useEffect(() => {
    let current = true;
    setReading(null);
    void loadReflection(location).then(value => { if (current) setReading(value); },
      () => { if (current) setReading({ kind: 'unavailable' }); });
    return () => { current = false; };
  }, [location, retry]);
  const item = readReflectionReview(location.search, location.state)?.approvalId;
  return <article className="reflection-sheet" data-testid="reflection-sheet">
    <header className="flex flex-wrap items-center justify-between gap-4">
      <h1 ref={heading} tabIndex={-1} className="reflection-heading focus:outline-none">{t(resolved ? 'pages.reflection.outcome' : deciding ? 'pages.reflection.decide' : 'pages.reflection.heading')}</h1>
      <Link className="reflection-link" to={returnToItem ? '/reflection' : '/focus'} state={returnToItem ? { item } : undefined}>
        {t(returnToItem ? 'pages.reflection.back' : 'pages.today.heading')}
      </Link>
    </header>
    {!reading ? <p role="status">{t('common.loading')}</p>
      : reading.kind === 'ready' ? <ReflectionReading reading={reading} onResolved={() => setResolved(true)} />
      : <section data-testid={'reflection-' + reading.kind} className="py-9">
          <p role="status" className="text-reading leading-relaxed">{t('pages.reflection.' + reading.kind)}</p>
          {reading.kind === 'unavailable' && <button type="button" className="reflection-link" onClick={() => setRetry(retry + 1)}>
            {t('pages.focus.workbench.retry')}
          </button>}
          {reading.kind === 'changed' && <Link className="reflection-link" to="/reflection">{t('pages.reflection.entry')}</Link>}
        </section>}
    <footer className="flex flex-wrap items-center gap-5 border-t border-line pt-3">
      <Link to="/workbench" data-testid="reflection-workbench" className="reflection-link">{t('pages.reflection.workbench')}</Link>
      {resolved && <Link className="reflection-link ml-auto" to="/reflection">{t('pages.reflection.another')}</Link>}
      {!deciding && reading && 'previous' in reading && <nav className="ml-auto flex gap-5">
        {reading.previous && <Link className="reflection-link" to="/reflection" state={{ item: reading.previous }}>{t('pages.reflection.previous')}</Link>}
        {reading.next && <Link className="reflection-link" to="/reflection" state={{ item: reading.next }}>{t('pages.reflection.next')}</Link>}
      </nav>}
    </footer>
  </article>;
}
