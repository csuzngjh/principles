import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchEvidenceChain } from '../../api.js';
import { truncateByCodePoints } from '../../utils/reading-layout.js';
import type { ApprovalsGroupedData } from '../../utils/validators.js';
import { actingAs } from '../../utils/console-target-store.js';
import { SourceChip } from '../../components/scope/source-chip.js';
import { reflectionReviewTarget } from '../focus/reflection-review.js';
import { reflectionChoices, sourceKey } from '../reflection/reflection-source.js';
import { readReflectionMaterial } from '../reflection/reflection-material.js';
import type { ReviewItem } from '../review/review-items.js';
import { deriveReviewNarrative, isPurelyTechnical } from '../review/review-narrative.js';

/** Read only the card the existing Start/Resume action will open. The
 * reflection list has a different ordering; never borrow its first result. */
async function readOpening(item: ReviewItem, approvals: ApprovalsGroupedData, active: () => boolean) {
  const chain = await fetchEvidenceChain();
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
  const verified = await readReflectionMaterial(group.principleId, record, episode);
  if (verified.kind === 'unavailable' || verified.kind === 'changed') return { kind: 'unavailable' as const };
  if (verified.kind !== 'ready') return null;
  const proposal = verified.candidate.material.exactBody?.text;
  const target = reflectionReviewTarget(verified.candidate.expectedReview);
  if (!target || !proposal) return null;
  if (isPurelyTechnical(proposal)) return { kind: 'technical' as const };
  return {
    kind: 'ready' as const,
    host: episode.hostKind, date: new Date(original.occurredAt || episode.observedAt),
    target: { to: target.to, state: { ...target.state, source: sourceKey(episode) } },
    original,
  };
}

type Opening = Awaited<ReturnType<typeof readOpening>>;

export function useTodayOpening(item?: ReviewItem, approvals?: ApprovalsGroupedData | null) {
  const [reading, setReading] = useState<{ item: ReviewItem; content: Opening }>();
  const eligible = approvals && !approvals.note?.trim() && item?.approval?.record.channel === 'prompt'
    && reflectionChoices(approvals, [], { ids: [], source: item.source }).some(choice => choice.record === item.approval?.record);
  useEffect(() => {
    if (!eligible || !approvals || !item) return;
    let active = true;
    // The card's evidence chain is its own workspace's: read as that workspace,
    // never as whichever one the shell is pointing at.
    const reading = item.source === null
      ? readOpening(item, approvals, () => active)
      : actingAs(item.source, () => readOpening(item, approvals, () => active));
    void reading.then(
      content => { if (active) setReading({ item, content }); },
      () => { if (active) setReading({ item, content: { kind: 'unavailable' } }); },
    );
    return () => { active = false; };
  }, [eligible, item, approvals]);
  if (!eligible || !item) return null;
  return reading?.item === item ? reading.content : undefined;
}

export function TodayReading({ item, source }: { item: ReviewItem; source: Opening | undefined }) {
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
      {item.approval?.record.channel === 'prompt' && <p className="text-body text-ink-3">
        {t(source?.kind === 'technical' ? 'pages.today.technicalSource' : source?.kind === 'unavailable'
          ? 'pages.today.sourceReadUnavailable' : 'pages.today.noSource')}
      </p>}
    </section>;
  }
  const { original, host, date } = source;
  return <article className="today-incident" data-testid="today-incident">
    <header className="today-byline">
      <h2 className="today-kicker">{t(original.ownerManual ? 'pages.reflection.you' : 'pages.reflection.record')}</h2>
      <span>{t('pages.ingestionStatus.host.' + host)}</span>
      {item.source !== null && <SourceChip source={item.source} />}
      {!Number.isNaN(date.getTime()) && <time dateTime={date.toISOString()}>{date.toLocaleString(i18n.language, {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
      })}</time>}
    </header>
    <blockquote className="today-statement">{truncateByCodePoints(original.text, 120)}</blockquote>

  </article>;
}
