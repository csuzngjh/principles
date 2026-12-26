/**
 * One quiet sentence on Today about what the rules did in the past 7 days.
 *
 * It reads `GET /api/rule-policy/activity` on its own, so it never waits for
 * or changes the review queue. While loading it renders nothing. Any failure
 * (rejection, `success: false`, a body that does not parse) is shown as one
 * calm "can't read right now" sentence with no numbers.
 *
 * A rule whose approved level cannot act comes before every count
 * (SPEC-PD-RULE-POLICY-IMPACT-001 §6.1): a protection that is not running
 * matters more than how many times the other rules checked something.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { fetchRuleActivitySummary } from '../../api.js';
import {
  glanceKind,
  glanceTotals,
  hasUnreadableItems,
  impactSentence,
  parseRuleActivitySummary,
  restrictedEntries,
  type I18nRef,
  type TranslateFn,
  type UiRuleActivityEntry,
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

function translateRef(ref: I18nRef, t: TranslateFn): string {
  return t(ref.key, { ...ref.params });
}

/** The verdicts the Owner can open for a rule that cannot act: the ones that called for action, else every verdict. */
function verdictCountOf(entry: UiRuleActivityEntry): number {
  if (entry.activity.status !== 'ok') return 0;
  const { impact } = entry.activity;
  return impact.blockDecisions > 0 ? impact.blockDecisions : impact.evaluated;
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
  const restricted = summary === null ? [] : restrictedEntries(summary);
  const [firstRestricted, ...otherRestricted] = restricted;
  const firstSentence = firstRestricted === undefined ? null : impactSentence(firstRestricted);
  // The verdicts the Owner can open for a rule that cannot act: the ones that called for action, else every verdict.
  const firstVerdicts = firstRestricted === undefined ? 0 : verdictCountOf(firstRestricted);
  const partial = summary !== null && (kind === 'normal' || kind === 'allZero' || kind === 'attention')
    && (summary.entries.some(entry => entry.runningState.state === 'unknown'
      || (entry.runningState.state === 'running' && entry.activity.status === 'unavailable'))
      || summary.unavailable.some(item => item.notRunning !== true && item.malformed !== true));

  // `hidden` with every rule not running keeps the not-running sentence and the link.
  const undecidable = summary?.entries.reduce((sum, entry) => sum + (
    entry.runningState.state === 'running' && entry.activity.status === 'ok' ? entry.activity.counts.undecidable : 0
  ), 0) ?? 0;
  let sentence: string | null = null;
  if (kind === 'hidden') {
    sentence = notRunning === 0 ? t('pages.today.rules.noRules') : null;
  } else if (kind === 'unreadable' || totals === null) {
    sentence = t('pages.today.rules.unavailable');
  } else if (kind === 'allZero' || (kind === 'attention' && totals.checked === 0)) {
    sentence = t('pages.today.rules.allZero', { rules: totals.runningRuleCount });
  } else {
    const multiple = summary?.operationCount !== undefined && summary.operationCount < totals.checked;
    sentence = t(multiple ? 'ruleEvents.shared' : 'pages.today.rules.glance', {
      operations: summary?.operationCount,
      rules: totals.runningRuleCount,
      checked: totals.checked,
      followed: totals.followed,
      reminded: totals.reminded,
      blocked: totals.blocked,
    });
  }

  return (
    <div className="mt-4 space-y-1 text-body leading-relaxed text-ink-3" data-testid="rule-glance">
      <h3 className="font-medium text-ink">{t('ruleEvents.heading')}</h3>
      {kind === 'attention' && totals !== null && (
        <div className="space-y-1" data-testid="rule-glance-restricted">
          <p className="text-ink-2">{t('pages.today.rules.restricted', { count: totals.restrictedRuleCount })}</p>
          {firstRestricted !== undefined && firstSentence !== null && (
            <p className="text-ink" data-testid="rule-glance-restricted-rule">
              <strong className="font-medium">{firstRestricted.title}</strong>
              {firstRestricted.activity.status === 'ok' && firstRestricted.activity.impact.hosts.length > 0 &&
                <span> · {firstRestricted.activity.impact.hosts.join(' / ')}</span>}
              {'　'}
              {translateRef(firstSentence, t)}
            </p>
          )}
          {otherRestricted.length > 0 && (
            <p data-testid="rule-glance-restricted-others">{t('pages.today.rules.restrictedOthers', { count: otherRestricted.length })}</p>
          )}
          <p className="space-x-4">
            {firstRestricted !== undefined && (
              <Link
                to={`/activation?activationId=${encodeURIComponent(firstRestricted.activationId)}`}
                className="inline-block text-gov underline underline-offset-4"
                data-testid="rule-glance-review-enforcement"
              >
                {t('pages.today.rules.reviewEnforcement')}
              </Link>
            )}
            {firstRestricted !== undefined && firstVerdicts > 0 && (
              <Link to={RULE_OVERVIEW_PATH} className="inline-block text-gov underline underline-offset-4" data-testid="rule-glance-view-verdicts">
                {t('pages.today.rules.viewVerdicts', { count: firstVerdicts })}
              </Link>
            )}
          </p>
        </div>
      )}
      {sentence !== null && <p data-testid="rule-glance-sentence">{sentence}</p>}
      {totals && undecidable > 0 && undecidable === totals.checked && <p>{t('ruleEvents.allUnknown')}</p>}
      {undecidable > 0 && <p data-testid="rule-glance-unknown">{t('pages.today.rules.undecidable', { count: undecidable })}</p>}
      {partial && <p data-testid="rule-glance-partial">{t('pages.today.rules.partial')}</p>}
      {summary !== null && hasUnreadableItems(summary) && (
        <p data-testid="rule-glance-unreadable-items">{t('pages.today.rules.unreadableItems')}</p>
      )}
      {notRunning > 0 && (
        <p data-testid="rule-glance-not-running">{t('pages.today.rules.notRunning', { count: notRunning })}</p>
      )}
      <Link to={RULE_OVERVIEW_PATH} className="inline-block text-gov underline underline-offset-4" data-testid="rule-glance-link">
        {t('pages.today.rules.link')}
      </Link>
    </div>
  );
}
