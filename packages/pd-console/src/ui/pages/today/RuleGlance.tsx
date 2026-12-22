/**
 * One quiet sentence on Today about what the rules did in the past 7 days.
 *
 * It reads `GET /api/rule-policy/activity` on its own, so it never waits for
 * or changes the review queue. While loading it renders nothing. Any failure
 * (rejection, `success: false`, a body that does not parse) is shown as one
 * calm "can't read right now" sentence with no numbers.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { fetchRuleActivitySummary } from '../../api.js';
import {
  glanceKind,
  glanceTotals,
  parseRuleActivitySummary,
  type UiRuleActivitySummary,
} from '../activation/rule-activity.js';

type GlanceState =
  | { readonly status: 'loading' }
  | { readonly status: 'done'; readonly summary: UiRuleActivitySummary | null };

const RULE_OVERVIEW_PATH = '/activation#rule-overview';

async function readSummary(): Promise<UiRuleActivitySummary | null> {
  try {
    const response = await fetchRuleActivitySummary();
    if (!response?.success) return null;
    return parseRuleActivitySummary(response.data);
  } catch {
    // Silent by design: Today stays calm, and the glance reports "unreadable".
    return null;
  }
}

export function RuleGlance() {
  const { t } = useTranslation();
  const [state, setState] = useState<GlanceState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    void readSummary().then((summary) => {
      if (active) setState({ status: 'done', summary });
    });
    return () => { active = false; };
  }, []);

  if (state.status === 'loading') return null;

  const { summary } = state;
  const kind = glanceKind(summary);
  const totals = summary === null ? null : glanceTotals(summary);
  const notRunning = totals?.notRunning ?? 0;
  const partial = summary !== null && (kind === 'normal' || kind === 'allZero')
    && (summary.entries.some(entry => entry.runningState.state === 'unknown'
      || (entry.runningState.state === 'running' && entry.activity.status === 'unavailable'))
      || summary.unavailable.some(item => item.notRunning !== true));

  // `hidden` with every rule not running keeps the not-running sentence and the link.
  if (kind === 'hidden' && notRunning === 0) return null;
  let sentence: string | null = null;
  if (kind === 'hidden') {
    sentence = null;
  } else if (kind === 'unreadable' || totals === null) {
    sentence = t('pages.today.rules.unavailable');
  } else if (kind === 'allZero') {
    sentence = t('pages.today.rules.allZero', { rules: totals.runningRuleCount });
  } else {
    sentence = t('pages.today.rules.glance', {
      rules: totals.runningRuleCount,
      checked: totals.checked,
      followed: totals.followed,
      reminded: totals.reminded,
      blocked: totals.blocked,
    });
  }

  return (
    <div className="mt-4 space-y-1 text-body leading-relaxed text-ink-3" data-testid="rule-glance">
      {sentence !== null && <p data-testid="rule-glance-sentence">{sentence}</p>}
      {partial && <p data-testid="rule-glance-partial">{t('pages.today.rules.partial')}</p>}
      {notRunning > 0 && (
        <p data-testid="rule-glance-not-running">{t('pages.today.rules.notRunning', { count: notRunning })}</p>
      )}
      <Link to={RULE_OVERVIEW_PATH} className="inline-block text-gov underline underline-offset-4" data-testid="rule-glance-link">
        {t('pages.today.rules.link')}
      </Link>
    </div>
  );
}
