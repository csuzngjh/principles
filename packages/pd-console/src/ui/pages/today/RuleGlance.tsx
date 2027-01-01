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
 *
 * Scope: a single-workspace instance keeps the unaddressed read exactly as
 * before. An aggregate instance reads each readable workspace on its own (the
 * route answers for one workspace at a time) and shows one line per workspace
 * — never a sum across workspaces, where the same rule id may be deployed in
 * more than one ledger.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { fetchRuleActivitySummary } from '../../api.js';
import type { ConsoleTarget } from '../../utils/console-target.js';
import { readScopeOf, useConsoleTargetState } from '../../utils/console-target-store.js';
import { stampOfTarget, useTargetReads } from '../../utils/scope-read.js';
import { SourceChip } from '../../components/scope/source-chip.js';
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

/** The verdict body for one summary — shared by the single scope and each workspace row of an aggregate scope. */
function RuleGlanceBody({ summary, target = null }: { readonly summary: UiRuleActivitySummary | null; readonly target?: ConsoleTarget | null }) {
  const { t } = useTranslation();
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
    <>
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
                to={target === null
                  ? `/activation?activationId=${encodeURIComponent(firstRestricted.activationId)}`
                  : `/activation?activationId=${encodeURIComponent(firstRestricted.activationId)}&workspaceRef=${encodeURIComponent(target.workspaceRef)}`}
                className="inline-block text-gov underline underline-offset-4"
                data-testid="rule-glance-review-enforcement"
              >
                {t('pages.today.rules.reviewEnforcement')}
              </Link>
            )}
            {firstRestricted !== undefined && firstVerdicts > 0 && (
              <Link
                to={target === null
                  ? RULE_OVERVIEW_PATH
                  : `/activation?workspaceRef=${encodeURIComponent(target.workspaceRef)}#rule-overview`}
                className="inline-block text-gov underline underline-offset-4"
                data-testid="rule-glance-view-verdicts"
              >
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
    </>
  );
}

function RuleGlanceLink() {
  const { t } = useTranslation();
  return (
    <Link to={RULE_OVERVIEW_PATH} className="inline-block text-gov underline underline-offset-4" data-testid="rule-glance-link">
      {t('pages.today.rules.link')}
    </Link>
  );
}

/** Single-workspace instance: the unaddressed read as the page has always made it. */
function SingleRuleGlance() {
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

  return (
    <div className="mt-4 space-y-1 text-body leading-relaxed text-ink-3" data-testid="rule-glance">
      <h3 className="font-medium text-ink">{t('ruleEvents.heading')}</h3>
      <RuleGlanceBody summary={state.summary} />
      <RuleGlanceLink />
    </div>
  );
}

/** Aggregate instance: each readable workspace's own activity, never summed. */
function ScopedRuleGlance() {
  const { t } = useTranslation();
  const reads = useTargetReads<UiRuleActivitySummary>({
    path: '/api/rule-policy/activity',
    validate: parseRuleActivitySummary,
  });
  if (!reads.settled || reads.reads.length === 0) return null;

  return (
    <div className="mt-4 space-y-1 text-body leading-relaxed text-ink-3" data-testid="rule-glance">
      <h3 className="font-medium text-ink">{t('ruleEvents.heading')}</h3>
      {reads.reads.map((read, index) => {
        const target = read.target;
        const key = target?.workspaceRef ?? `workspace-${index}`;
        return (
          <div key={key} className="today-rule-glance-workspace" data-testid="rule-glance-workspace" data-workspace={target?.name ?? ''}>
            {target !== null && <SourceChip source={stampOfTarget(target)} className="today-rule-glance-chip" />}
            <div className="today-rule-glance-body">
              {read.status === 'ok' && read.data !== null
                ? <RuleGlanceBody summary={read.data} target={target} />
                : <p data-testid="rule-glance-workspace-unavailable">
                  {read.status === 'timeout'
                    ? t('pages.today.rules.workspaceUnavailable', { reason: t('components.scope.reason.timeout') })
                    : read.error
                      ? t('pages.today.rules.workspaceUnavailable', { reason: read.error })
                      : t('pages.today.rules.unavailable')}
                </p>}
            </div>
          </div>
        );
      })}
      <RuleGlanceLink />
    </div>
  );
}

export function RuleGlance() {
  const state = useConsoleTargetState();
  if (readScopeOf(state).kind === 'single') return <SingleRuleGlance />;
  if (state.catalog === null) return null;
  return <ScopedRuleGlance />;
}
