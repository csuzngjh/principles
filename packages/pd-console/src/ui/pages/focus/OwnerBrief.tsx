import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchApprovalBrief } from '../../api.js';
import type { ApprovalReviewGuard } from '../../utils/approval-review.js';
import type { ApprovalBrief, BriefLine, BriefResponse } from '../../../shared/owner-brief.js';
import { isPurelyTechnical } from '../review/review-narrative.js';
import { TechnicalText } from '../review/TechnicalText.js';
import { truncateByCodePoints } from '../../utils/reading-layout.js';

export function useApprovalBrief(guard: ApprovalReviewGuard | undefined, principleId: string) {
  const [state, setState] = useState<{ guard:ApprovalReviewGuard; data:ApprovalBrief|null; unavailable:boolean }>();
  const [accepted, setAccepted] = useState<string>();
  useEffect(() => {
    if (!guard || guard.artifactState !== 'present') return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh(version: ApprovalReviewGuard & {artifactState:'present'}) {
      // A brief that cannot be read never blocks the original reading: it shows
      // as "unavailable" and the approval material below stays fully usable.
      let value: BriefResponse | undefined;
      try {
        const response = await fetchApprovalBrief(version.approvalId);
        value = response?.success ? response.data : undefined;
      } catch {
        value = undefined;
      }
      if (!current) return;
      const data = value && 'receipt' in value && value.approvalId === version.approvalId && value.principleId === principleId
        && value.channel === version.channel && value.artifactId === version.artifactId && value.artifactDigest === version.artifactDigest ? value : null;
      setState({guard:version,data,unavailable: !data && value?.status !== 'off'});
      if (value?.status !== 'off') timer = setTimeout(() => { void refresh(version); },data?.status === 'pending' ? 5000 : 20000);
    }
    void refresh(guard);
    return () => { current = false; clearTimeout(timer); };
  },[guard,principleId]);
  const data = state && state.guard === guard && state.data?.principleId === principleId ? state.data : null;
  return { data, unavailable: state !== undefined && state.guard === guard && state.unavailable, acknowledged:!!data && accepted === data.receipt,
    setAcknowledged:(yes:boolean) => setAccepted(yes ? data?.receipt : undefined) };
}

function Citation({line, inlineSources = false}:{line:BriefLine;inlineSources?:boolean}) {
  const { t } = useTranslation();
  const sources = <>{line.sources.map((source,index) => <p key={index} className="mt-1 whitespace-pre-wrap border-l-2 border-line pl-3 text-body text-ink-2"><TechnicalText text={source}/></p>)}</>;
  return <div className="mt-2 break-words">
    <p className={line.high ? 'font-medium text-amber' : undefined}>{line.high && t('pages.brief.high')}<TechnicalText text={line.text}/></p>
    {line.sources.length > 0 && (inlineSources ? sources : <details className="mt-1 text-caption text-ink-3">
      <summary className="cursor-pointer text-gov">{t('pages.brief.source')}</summary>
      {sources}
    </details>)}
  </div>;
}

// The deterministic fallback is an excerpt, not a new model judgment. Keep
// the daily reading short without rewriting or dropping any original material.
// Only the focused reader supplies the original-material disclosure and
// enforces read_full. Other readers retain their existing layout.
export const isFocusedExcerpt = (b: ApprovalBrief | null): boolean =>
  b?.status === 'ready' && b.origin === 'templated' && b.gate === 'read_full';

// Show a short *quotation*, not a model-generated paraphrase. Never present an
// identifier or a raw JSON document as a human-readable incident or principle.
function TemplatedReading({brief:b,showEvent,children}:{brief:ApprovalBrief;showEvent:boolean;children?:ReactNode}) {
  const {t} = useTranslation();
  const excerpt = (text:string, bound:number, fallback:string) => {
    const value = text.trim().replace(/\s+/g, ' ');
    if (!value || isPurelyTechnical(value)) return t(fallback);
    if (Array.from(value).length <= bound) return value; // Keep short qualifications, not just sentence one.
    const first = value.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0];
    return first && Array.from(first).length < bound ? first + '…' : truncateByCodePoints(value, bound);
  };
  const important = b.risks.filter(line => line.high);
  return <>
    <div className="quiet-scene">
      {showEvent && <dl className="quiet-context"><div><dt>{t('pages.brief.thisTime')}</dt>
        <dd><TechnicalText text={excerpt(b.event.text, 60, 'pages.brief.incidentInMaterial')}/></dd></div></dl>}
    </div>
    <div className="quiet-decision">
      <div className="quiet-hero">
        <div><p className="quiet-label"><span>{t('pages.brief.nextTime')}</span>
          <span role="status">{t('pages.brief.templated')}</span></p>
          <h2 className="quiet-proposal"><TechnicalText text={excerpt(b.claim.text, 84, 'pages.brief.proposalInMaterial')}/></h2>
        </div>
      </div>
      <dl className="quiet-context">
        <div><dt>{t('pages.brief.afterAdopt')}</dt><dd>{excerpt(b.execution, 72, 'pages.brief.effectInMaterial')}</dd></div>
      </dl>
      {(b.risks.length > 0 || b.unknowns.length > 0) && <p className="quiet-notes">
        {[b.risks.length > 0 && t('pages.brief.recordedRisks',{count:b.risks.length}),
          important.length > 0 && t('pages.brief.importantRisks',{count:important.length}),
          b.unknowns.length > 0 && t('pages.brief.unconfirmedCount',{count:b.unknowns.length})].filter(Boolean).join(' · ')}
      </p>}
      {important.length > 0 && <p className="quiet-warning">
        <TechnicalText text={excerpt(important[0]!.text, 80, 'pages.brief.riskInMaterial')}/>
      </p>}
      {children}
    </div>
  </>;
}

export function TemplatedEvidence({brief:b,showEvent}:{brief:ApprovalBrief;showEvent:boolean}) {
  const {t} = useTranslation();
  return <div className="mt-3 space-y-4" data-testid="owner-brief-evidence">
        {showEvent && <div><h3 className="font-medium text-ink-2">{t('pages.judgment.incident')}</h3>
          <Citation line={b.event} inlineSources/>{b.points.map((line,index)=><Citation key={index} line={line} inlineSources/>)}</div>}
        <div><h3 className="font-medium text-ink-2">{t('pages.judgment.behavior')}</h3><Citation line={b.claim} inlineSources/></div>
        <div><h3 className="font-medium text-ink-2">{t('pages.judgment.effect')}</h3><p className="mt-2 whitespace-pre-wrap">{b.execution}</p></div>
        {!!b.risks.length && <div><h3 className="font-medium text-amber">{t('pages.brief.risks')}</h3>
          {b.risks.map((line,index)=><Citation key={index} line={line} inlineSources/>)}</div>}
        {!!b.unknowns.length && <div><h3 className="font-medium text-ink-2">{t('pages.brief.unknown')}</h3>
          {b.unknowns.map((text,index)=><p key={index}>{text}</p>)}</div>}
      </div>;
}

export function OwnerBrief({reader, original, showEvent, allowAdvice, children}:{reader:ReturnType<typeof useApprovalBrief>;original?:()=>void;showEvent:boolean;allowAdvice:boolean;children?:ReactNode}) {
  const {t} = useTranslation();
  const b = reader.data;
  if (!b) return reader.unavailable ? <p role="status" className="text-body text-ink-3">{t('pages.brief.unavailable')}</p> : null;
  const compact = Boolean(original) && isFocusedExcerpt(b);
  return <section className={compact ? "quiet-reading break-words" : "judgment-panel space-y-4 break-words"} data-testid="owner-brief">
    {!compact && <header className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
      <span role="status">{t('pages.brief.by')} · {t('pages.brief.' + (b.status === 'ready' ? b.origin : b.status))}</span>
      {original ? <button type="button" className="reflection-link" onClick={original}>{t('pages.brief.original')}</button> :
        <a className="reflection-link" href="#approval-section-what" onClick={e=>{e.preventDefault();document.getElementById('approval-section-what')?.scrollIntoView();}}>{t('pages.brief.original')}</a>}
    </header>}
    {compact
      ? <TemplatedReading brief={b} showEvent={showEvent}>{children}</TemplatedReading> : <>
    {showEvent && <div><h3 className="font-medium text-ink-2">{t('pages.judgment.incident')}</h3>
      <Citation line={b.event}/>{b.points.map((line,index)=><Citation key={index} line={line}/>)}</div>}
    <div><h3 className="font-medium text-ink-2">{t('pages.judgment.behavior')}</h3>
      <div className="text-reading"><Citation line={b.claim}/></div></div>
    <div><h3 className="font-medium text-ink-2">{t('pages.judgment.effect')}</h3><p className="mt-2">{b.execution}</p></div>
    {!!b.risks.length && <div><h3 className="font-medium text-amber">{t('pages.brief.risks')}</h3>
      {b.risks.map((line,index)=><Citation key={index} line={line}/>)}</div>}
    {!!b.unknowns.length && <div><h3 className="font-medium text-ink-2">{t('pages.brief.unknown')}</h3>
      {b.unknowns.map((text,index)=><p key={index}>{text}</p>)}</div>}
    </>}
    {b.recommendation !== 'none' && allowAdvice && <p>{t('pages.brief.' + b.recommendation)} · {b.reason}</p>}
    {b.gate === 'acknowledge_risks' && <label className="flex items-start gap-2">
      <input type="checkbox" checked={reader.acknowledged} onChange={e => reader.setAcknowledged(e.target.checked)}/>{t('pages.brief.ack')}</label>}
  </section>;
}
