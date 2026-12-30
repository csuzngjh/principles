import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { request } from '../../api-client.js';
import { Button } from '../../components/ui/button.js';

interface Health {
  paused: boolean;
  overridden: boolean;
  writable: boolean;
  hosts: {host:string; enabled:boolean; reason:string}[];
  counts: {host:string; opportunities:number; sessions:number; latest:string | null}[] | null;
}

function valid(value: unknown): value is Health {
  const record = (v: unknown): v is Record<string,unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return record(value) && typeof value.paused === 'boolean' && typeof value.writable === 'boolean'
    && typeof value.overridden === 'boolean' && Array.isArray(value.hosts) && value.hosts.length === 3
    && value.hosts.every((h:unknown) => record(h) && typeof h.host === 'string' && typeof h.enabled === 'boolean' && typeof h.reason === 'string')
    && (value.counts === null || (Array.isArray(value.counts) && value.counts.every((r:unknown) =>
      record(r) && typeof r.host === 'string' && count(r.opportunities) && count(r.sessions)
      && (r.latest === null || typeof r.latest === 'string'))));
}

const read = (paused?:boolean) => request('/api/ingestion/dataset-health',
  paused === undefined ? undefined : {method:'PATCH', body:JSON.stringify({paused})}, value => valid(value) ? value : null);

export function DatasetHealth() {
  const {t} = useTranslation();
  const [health,setHealth] = useState<Health | null>();
  const [saving,setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void read().then(r => { if (current) setHealth(r.success ? r.data : null); });
    return () => { current = false; };
  },[]);
  if (health === undefined) return null;
  if (health === null) return <p role="alert">{t('pages.ingestionStatus.datasetError')}</p>;
  return <section className="my-4 rounded-lg border border-line p-4 text-sm space-y-2" data-testid="dataset-health">
    <div className="flex justify-between items-center">
      <h3>{t('pages.ingestionStatus.datasetTitle')}</h3>
      <Button size="sm" variant="outline" disabled={saving || !health.writable} onClick={async () => {
        setSaving(true);
        const response = await read(!health.paused);
        setHealth(response.success ? response.data : null);
        setSaving(false);
      }}>{t(health.paused ? 'pages.ingestionStatus.datasetResume' : 'pages.ingestionStatus.datasetPause')}</Button>
    </div>
    <p className="text-ink-3">{t('pages.ingestionStatus.datasetHint')}</p>
    {health.hosts.map(row => {
      const count = health.counts?.find(c => c.host === row.host);
      return <p key={row.host}>
        <strong>{row.host}</strong> · {t(row.enabled ? 'pages.ingestionStatus.datasetOn' : 'pages.ingestionStatus.datasetOff')}
        {' · '}{health.counts === null ? t('pages.ingestionStatus.datasetUnread') :
          t('pages.ingestionStatus.datasetCounts',{sessions:count?.sessions ?? 0, opportunities:count?.opportunities ?? 0})}
        {count?.latest && ' · ' + new Date(count.latest).toLocaleString()}
        {!row.enabled && !health.paused && ' · ' + row.reason}
      </p>;
    })}
    {health.overridden && <p>{t('pages.ingestionStatus.datasetOverride')}</p>}
  </section>;
}
