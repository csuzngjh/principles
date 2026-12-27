import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { request } from '../../api-client.js';
import { isOutcomeCategory } from './rule-activity.js';

type Scope = { activationId: string; mode: 'live' | 'shadow' };
type Query = Scope & { page: number; unknownOnly: boolean };
type Item = { eventId: string; host: string; at: string; category: string; reason: string | null };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEvents(value: unknown, query: Query) {
  if (!object(value) || value.activationId !== query.activationId || value.mode !== query.mode ||
    value.page !== query.page || value.unknownOnly !== query.unknownOnly || typeof value.more !== 'boolean'
    || !Array.isArray(value.items) || value.items.length > 20) return null;
  const items: Item[] = [];
  for (const item of value.items) {
    if (!object(item) || !isOutcomeCategory(item.category)
      || typeof item.eventId !== 'string' || !/^[a-f0-9]{64}$/.test(item.eventId)
      || typeof item.at !== 'string' || !Number.isFinite(Date.parse(item.at))
      || typeof item.host !== 'string' || !['codex','openclaw','workbuddy'].includes(item.host)
      || (query.unknownOnly && item.category !== 'undecidable')
      || !(item.reason === null || (typeof item.reason === 'string'
        && ['command_dynamic_unresolved','command_unparsed','host_did_not_provide','parse_failed'].includes(item.reason)))) return null;
    items.push({ eventId: item.eventId, host: item.host, at: item.at, category: item.category, reason: item.reason });
  }
  return { items, more: value.more };
}

export function RuleEvents({ activationId, mode }: Scope) {
  const { t } = useTranslation();
  const [query, setQuery] = useState<Query | null>(null);
  const [result, setResult] = useState<ReturnType<typeof parseEvents> | undefined>();
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ activationId, page: String(query.page), unknown: query.unknownOnly ? '1' : '0' });
    void request('/api/rule-policy/events?' + params.toString(), { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setResult(response.success ? parseEvents(response.data, query) : null);
      }).catch(() => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [activationId, query]);
  const show = (unknownOnly: boolean, page = 1) => {
    setResult(undefined);
    setQuery({ activationId, mode, page, unknownOnly });
  };
  return <section className="mt-3 text-caption text-ink-2">
    <div className="flex flex-wrap gap-4 text-gov underline underline-offset-4">
      <button type="button" onClick={() => show(false)}>{t('ruleEvents.all')}</button>
      <button type="button" data-testid="unknown-events" onClick={() => show(true)}>{t('ruleEvents.why')}</button>
    </div>
    <details className="mt-3 rounded-md border border-line px-3 py-2" data-testid="rule-verify">
      <summary className="cursor-pointer font-medium text-ink">{t('ruleEvents.verify')}</summary>
      <ol className="mt-2 list-decimal space-y-1 pl-5">
        <li>{t(mode === 'shadow' ? 'ruleEvents.shadow' : 'ruleEvents.delivered')}</li>
        <li>{t('ruleEvents.repair')}</li>
        <li>{t('ruleEvents.nextTask')}</li>
      </ol>
      <p className="mt-2">{t('ruleEvents.notEnough')}</p>
    </details>
    {query && <div aria-live="polite" className="mt-2 space-y-2">
      {result === undefined ? t('common.loading') : result === null ? t('ruleEvents.error') : <>
        <p>{t('ruleEvents.limit')}</p>
        {result.items.length === 0 && <p>{t('ruleEvents.empty')}</p>}
        <ol>{result.items.map(item => <li className="border-b border-line py-2 break-words" key={item.eventId}>
          <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time> · {item.host} · #{item.eventId.slice(0, 12)}
          <p>{t(`pages.rulePolicy.overview.moments.outcome.${mode}.${item.category}`)}</p>
          {item.category === 'undecidable' && <p>{t(`ruleEvents.${item.reason ?? 'missing'}`)}</p>}
        </li>)}</ol>
        <div className="flex gap-4 text-gov">
          {query.page > 1 && <button onClick={() => show(query.unknownOnly, query.page - 1)}>{t('ruleEvents.previous')}</button>}
          {result.more && <button onClick={() => show(query.unknownOnly, query.page + 1)}>{t('ruleEvents.next')}</button>}
        </div>
      </>}
      <button onClick={() => setQuery(null)}>{t('ruleEvents.close')}</button>
    </div>}
  </section>;
}
