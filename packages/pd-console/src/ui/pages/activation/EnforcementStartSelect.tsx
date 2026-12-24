/**
 * The starting level of a rule, as the server says it may be chosen
 * (SPEC-PD-RULE-POLICY-IMPACT-001 R1, D02).
 *
 * Every level is listed. The ones the server refuses stay visible but cannot be
 * picked, each with the reason, so the Owner sees that a level exists and why it
 * is not open here. The page judges nothing: `options` is the server's verdict.
 */
import { useTranslation } from 'react-i18next';
import type { TranslateFn } from './rule-activity.js';
import { EVERY_LEVEL_OFFERED, reasonKeyOf, type PolicyEnforcementOptionsView } from './policy-enforcement-options.js';
import type { PolicyEnforcementStart } from './policy-enforcement.js';

export function isLevelOffered(options: PolicyEnforcementOptionsView | null, start: string): boolean {
  const view = options ?? EVERY_LEVEL_OFFERED;
  return view.options.some((option) => option.start === start && option.offered);
}

function UnofferedReasons({ options, testId, t }: { options: PolicyEnforcementOptionsView; testId: string; t: TranslateFn }) {
  const unoffered = options.options.filter((option) => !option.offered);
  if (unoffered.length === 0) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-ink-3" data-testid={`${testId}-unoffered`}>
      {unoffered.map((option) => (
        <li key={option.start}>
          {t(`pages.activation.policyEnforcement.start.${option.start}`)}
          {': '}
          {option.reason === null
            ? t('pages.activation.policyEnforcement.unavailable.unknown')
            : t(`pages.activation.policyEnforcement.unavailable.${reasonKeyOf(option.reason)}`, { defaultValue: t('pages.activation.policyEnforcement.unavailable.unknown') })}
        </li>
      ))}
    </ul>
  );
}

export function EnforcementStartSelect({
  value,
  onChange,
  options,
  ariaLabel,
  testId,
  className,
  allowUnset = true,
}: {
  value: string;
  onChange: (start: PolicyEnforcementStart) => void;
  /** null: the server sent no judgement; every level is offered. */
  options: PolicyEnforcementOptionsView | null;
  ariaLabel: string;
  testId: string;
  className?: string;
  /** Whether the list opens with a "choose" entry for a level not chosen yet. Off where a level is always selected. */
  allowUnset?: boolean;
}) {
  const { t: translate } = useTranslation();
  const t: TranslateFn = (key, params) => translate(key, params);
  const view = options ?? EVERY_LEVEL_OFFERED;
  const known = view.options.some((option) => option.start === value);
  return (
    <>
      <select
        aria-label={ariaLabel}
        data-testid={testId}
        value={known ? value : ''}
        onChange={(event) => {
            const next = event.target.value;
            if (view.options.some((option) => option.start === next && option.offered)) onChange(next as PolicyEnforcementStart);
          }}
        className={className ?? 'mt-1 w-full rounded-[6px] border border-line bg-panel px-2.5 py-2 text-body text-ink'}
      >
        {allowUnset && <option value="">{t('pages.activation.policyEnforcement.choose')}</option>}
        {view.options.map((option) => (
          <option key={option.start} value={option.start} disabled={!option.offered}>
            {t(`pages.activation.policyEnforcement.start.${option.start}`)}
            {!option.offered && option.reason !== null ? ` · ${t(`pages.activation.policyEnforcement.unavailable.${reasonKeyOf(option.reason)}`, { defaultValue: t('pages.activation.policyEnforcement.unavailable.unknown') })}` : ''}
          </option>
        ))}
      </select>
      {/* The point where the rule is judged does not change with the chosen level: it is stated once, under the list. */}
      {options !== null && (
        <>
          <p className="mt-1.5 text-ink-2" data-testid={`${testId}-point`}>
            {t(`pages.activation.policyEnforcement.point.${options.evaluationPoint}`)}
          </p>
          <UnofferedReasons options={options} testId={testId} t={t} />
        </>
      )}
    </>
  );
}
