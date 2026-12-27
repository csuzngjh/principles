import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowLeft, BookOpen, Compass, Waves } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

type MainLocation = { pathname: string; search: string };

export function fullMaterialsPath(item?: string): string {
  const params = new URLSearchParams({ view: 'full' });
  if (item) params.set('review', item);
  return '/workbench?' + params.toString();
}

/** An old exact-item URL opens the quiet reader unless the user asked for all materials.
 * This is a layout choice, never a decision credential. */
export function isJudgmentPath({ pathname, search }: MainLocation): boolean {
  if (pathname !== '/workbench') return false;
  const params = new URLSearchParams(search);
  return params.has('review') && params.get('view') !== 'full';
}

export function JudgmentSheet({ label, children, footer, back = '/focus' }: {
  label: string; children: ReactNode; footer?: ReactNode; back?: string;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [label]);
  return <>
    <nav className="judgment-navigation" aria-label={t('pages.review.backToday')}>
      <Link to={back} replace className="reflection-link judgment-return" data-testid="judgment-return">
        <ArrowLeft aria-hidden="true" focusable="false" strokeWidth={1.8}/>
        {t('pages.review.backToday')}
      </Link>
    </nav>
    <article className="reflection-sheet judgment-sheet" data-testid="reflection-sheet">
      <header className="judgment-head">
        <div>
          <p className="judgment-kicker">{t('pages.judgment.eyebrow')}</p>
          <h1 ref={heading} tabIndex={-1} className="reflection-heading">{label}</h1>
        </div>
      </header>
      {children}
      {footer && <footer className="judgment-foot">{footer}</footer>}
    </article>
  </>;
}

const readingCues = { evidence: BookOpen, behavior: Compass, effect: Waves } as const;

export function JudgmentSectionTitle({ cue, children }: { cue: keyof typeof readingCues; children: ReactNode }) {
  const Cue = readingCues[cue];
  return <h2 className="judgment-section-title">
    <Cue aria-hidden="true" focusable="false" strokeWidth={1.65} />
    <span>{children}</span>
  </h2>;
}

export function JudgmentContinuation({ next, nextState, replaceNext = false }: {
  next?: string; nextState?: { todayReviewId: string }; replaceNext?: boolean;
}) {
  const { t } = useTranslation();
  return <nav className="judgment-continuation" aria-label={t('pages.judgment.afterDecision')}>
    <Link to="/focus" className="reflection-link">{t('pages.judgment.stop')}</Link>
    {next && <Link to={next} replace={replaceNext} state={next === '/focus' ? { nextJudgment: true } : nextState} className="reflection-link">
      {t('pages.judgment.next')}
    </Link>}
  </nav>;
}
