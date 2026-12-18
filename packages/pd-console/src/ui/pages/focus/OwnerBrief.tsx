import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchApprovalBrief } from '../../api.js';
import type { ApprovalReviewGuard } from '../../utils/approval-review.js';
import type { ApprovalBrief, BriefLine, BriefResponse } from '../../../shared/owner-brief.js';
import { TechnicalText } from '../review/TechnicalText.js';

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

function Citation({line}:{line:BriefLine}) {
  const { t } = useTranslation();
  return <div className="mt-2 break-words">
    <p className={line.high ? 'font-medium text-amber' : undefined}>{line.high && t('pages.brief.high')}<TechnicalText text={line.text}/></p>
    {line.sources.length > 0 && <details className="mt-1 text-caption text-ink-3">
      <summary className="cursor-pointer text-gov">{t('pages.brief.source')}</summary>
      {line.sources.map((source,index) => <p key={index} className="mt-1 whitespace-pre-wrap border-l-2 border-line pl-3 text-body text-ink-2"><TechnicalText text={source}/></p>)}
    </details>}
  </div>;
}

export function OwnerBrief({reader, original, showEvent, allowAdvice}:{reader:ReturnType<typeof useApprovalBrief>;original?:()=>void;showEvent:boolean;allowAdvice:boolean}) {
  const {t} = useTranslation();
  const b = reader.data;
  if (!b) return reader.unavailable ? <p role="status" className="text-body text-ink-3">{t('pages.brief.unavailable')}</p> : null;
  return <section className="judgment-panel space-y-4 break-words" data-testid="owner-brief">
    <header className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
      <span role="status">{t('pages.brief.by')} · {t('pages.brief.' + (b.status === 'ready' ? b.origin : b.status))}</span>
      {original ? <button type="button" className="reflection-link" onClick={original}>{t('pages.brief.original')}</button> :
        <a className="reflection-link" href="#approval-section-what" onClick={e=>{e.preventDefault();document.getElementById('approval-section-what')?.scrollIntoView();}}>{t('pages.brief.original')}</a>}
    </header>
    {showEvent && <div><h3 className="font-medium text-ink-2">{t('pages.judgment.incident')}</h3>
      <Citation line={b.event}/>{b.points.map((line,index)=><Citation key={index} line={line}/>)}</div>}
    <div><h3 className="font-medium text-ink-2">{t('pages.judgment.behavior')}</h3>
      <div className="text-reading"><Citation line={b.claim}/></div></div>
    <div><h3 className="font-medium text-ink-2">{t('pages.judgment.effect')}</h3><p className="mt-2">{b.execution}</p></div>
    {!!b.risks.length && <div><h3 className="font-medium text-amber">{t('pages.brief.risks')}</h3>
      {b.risks.map((line,index)=><Citation key={index} line={line}/>)}</div>}
    {!!b.unknowns.length && <div><h3 className="font-medium text-ink-2">{t('pages.brief.unknown')}</h3>
      {b.unknowns.map((text,index)=><p key={index}>{text}</p>)}</div>}
    {b.recommendation !== 'none' && allowAdvice && <p>{t('pages.brief.' + b.recommendation)} · {b.reason}</p>}
    {b.gate === 'acknowledge_risks' && <label className="flex items-start gap-2">
      <input type="checkbox" checked={reader.acknowledged} onChange={e => reader.setAcknowledged(e.target.checked)}/>{t('pages.brief.ack')}</label>}
  </section>;
}
