import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchEvidenceChain } from '../../api.js';
import type { ApprovalsGroupedData } from '../../utils/validators.js';
import { SourceChip } from '../../components/scope/source-chip.js';
import { reflectionReviewTarget } from '../focus/reflection-review.js';
import { reflectionChoices, sourceKey } from '../reflection/reflection-source.js';
import { readReflectionMaterial } from '../reflection/reflection-material.js';
import type { ReviewItem } from '../review/review-items.js';
import { deriveReviewNarrative, isPurelyTechnical } from '../review/review-narrative.js';

/** Read only the card the existing Start/Resume action will open. The
 * reflection list has a different ordering; never borrow its first result. */
async function readOpening(item: ReviewItem, approvals: ApprovalsGroupedData, active: () => boolean) {
  const chain = await fetchEvidenceChain(item.source);
  if (!active()) return null;
  if (!chain.success || chain.data.degradedReason?.trim()) return { kind: 'unavailable' as const };
  const matches = reflectionChoices(approvals, chain.data.records, { ids: [], source: item.source })
    .filter(choice => choice.record.id === item.approval?.record.id);
  const [choice] = matches;
  if (matches.length !== 1 || !choice?.episode || choice.record !== item.approval?.record) return null;
  const { group, record, episode } = choice;
  const original = episode.correctionEvidence;
  if (!original) return null;
  if (isPurelyTechnical(original.text)) return { kind: 'technical' as const };
  const verified = await readReflectionMaterial(group.principleId, record, { episode, target: item.source });
  if (verified.kind === 'unavailable' || verified.kind === 'changed') return { kind: 'unavailable' as const };
  if (verified.kind !== 'ready') return null;
  const proposal = verified.candidate.material.exactBody?.text;
  const target = reflectionReviewTarget(verified.candidate.expectedReview);
  if (!target || !proposal) return null;
  if (isPurelyTechnical(proposal)) return { kind: 'technical' as const };
  const workspace = item.source === null ? '' : `&workspaceRef=${encodeURIComponent(item.source.workspaceRef)}`;
  return {
    kind: 'ready' as const,
    host: episode.hostKind, date: new Date(original.occurredAt || episode.observedAt),
    target: { to: `${target.to}${workspace}`, state: { ...target.state, source: sourceKey(episode) } },
    original,
    proposal,
  };
}

type Opening = Awaited<ReturnType<typeof readOpening>>;

/**
 * Break a quote at punctuation so each clause stays together on one line
 * (never splitting a CJK word across lines). Lossless for every input:
 * consecutive or leading punctuation is kept in a segment instead of being
 * skipped, so segments.join('') === text always holds.
 */
export function splitByClause(text: string): string[] {
  return text.match(/[^，。！？；：,.!?]+[，。！？；：,.!?]*|[，。！？；：,.!?]+/g) ?? [text];
}

export function useTodayOpening(item?: ReviewItem, approvals?: ApprovalsGroupedData | null) {
  const [reading, setReading] = useState<{ item: ReviewItem; content: Opening }>();
  const eligible = approvals && !approvals.note?.trim() && item?.approval?.record.channel === 'prompt'
    && reflectionChoices(approvals, [], { ids: [], source: item.source }).some(choice => choice.record === item.approval?.record);
  useEffect(() => {
    if (!eligible || !approvals || !item) return;
    let active = true;
    // The card's evidence chain is its own workspace's: read as that workspace,
    // never as whichever one the shell is pointing at.
    const reading = readOpening(item, approvals, () => active);
    void reading.then(
      content => { if (active) setReading({ item, content }); },
      () => { if (active) setReading({ item, content: { kind: 'unavailable' } }); },
    );
    return () => { active = false; };
  }, [eligible, item, approvals]);
  if (!eligible || !item) return null;
  return reading?.item === item ? reading.content : undefined;
}

export interface TodayReadingProps {
  item: ReviewItem;
  source: Opening | undefined;
  /** Opens the exact verified version through Today's own openItem routing. */
  onOpenOriginal?: () => void;
  /** Real remaining count in the today+leftover queue after the opening item. */
  remainingAfter?: number;
  /** Real count of earlier leftover items still waiting behind the opening item (never includes it). */
  leftoverBehind?: number;
}

export function TodayReading({ item, source, onOpenOriginal, remainingAfter, leftoverBehind }: TodayReadingProps) {
  const { t, i18n } = useTranslation();
  if (source === undefined) {
    return <p role="status" className="today-loading">{t('pages.today.reading')}</p>;
  }
  if (!source || source.kind !== 'ready') {
    const summary = deriveReviewNarrative(item, t, i18n.language);
    return <section className="today-summary" data-testid="today-source-gap">
      <h2 className="today-kicker">{t('pages.today.summary')}</h2>
      {item.source !== null && <SourceChip source={item.source} />}
      <p className="today-statement">{summary.heading}</p>
      {item.approval?.record.channel === 'prompt' && <p className="today-gap-note">
        {t(source?.kind === 'technical' ? 'pages.today.technicalSource' : source?.kind === 'unavailable'
          ? 'pages.today.sourceReadUnavailable' : 'pages.today.noSource')}
      </p>}
    </section>;
  }
  const { original, host, date, proposal } = source;
  const hostLabel = t(`pages.ingestionStatus.host.${host}`, { defaultValue: host });
  const clauses = splitByClause(original.text);
  const progressParts: string[] = [];
  if (remainingAfter !== undefined) {
    progressParts.push(remainingAfter > 0
      ? t('pages.today.remainingAfter', { count: remainingAfter })
      : t('pages.today.remainingLast'));
  }
  if (leftoverBehind !== undefined && leftoverBehind > 0) {
    progressParts.push(t('pages.today.leftoverBehind', { count: leftoverBehind }));
  }
  const progressLabel = progressParts.join(t('pages.today.finished.separator'));
  const dateLabel = !Number.isNaN(date.getTime())
    ? date.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
    : null;
  return <article className="today-incident" data-testid="today-incident">
    <h2 className="today-reading-quote">
      {clauses.map((clause, index) => <span key={index} className="today-phrase">{clause}</span>)}
    </h2>
    <div className="today-byline">
      {item.source !== null && <SourceChip source={item.source} />}
      <span className="today-byline-source">
        {t(original.ownerManual ? 'pages.today.bylineOwner' : 'pages.today.bylineRecord', { host: hostLabel })}
      </span>
      {dateLabel !== null && <>
        <span className="today-byline-sep" aria-hidden="true">·</span>
        <time dateTime={date.toISOString()}>{dateLabel}</time>
      </>}
      {onOpenOriginal !== undefined && <button type="button" className="today-text-link today-byline-verify" onClick={onOpenOriginal}>
        {t('pages.today.verifyOriginal')}
      </button>}
    </div>
    {proposal && <div className="manuscript-slip">
      <div className="slip-label">
        <span>{t('pages.today.proposalLabel')}</span>
        {progressLabel && <span className="slip-progress">{progressLabel}</span>}
      </div>
      <p className="slip-text">{proposal}</p>
      <p className="slip-foot">{t('pages.today.proposalNote')}</p>
    </div>}
  </article>;
}
