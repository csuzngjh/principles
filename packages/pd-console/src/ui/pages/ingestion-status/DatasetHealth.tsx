import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate } from '../../utils/format-date.js';
import { request } from '../../api-client.js';
import type { ConsoleTarget } from '../../utils/console-target.js';
import { useConsoleTargetState } from '../../utils/console-target-store.js';
import { TechnicalDetails, TechnicalRow } from '../../components/ui/technical-details.js';
import { Button } from '../../components/ui/button.js';

export interface Health {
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

export const validateDatasetHealth = (value: unknown): Health | null => valid(value) ? value : null;

const read = (target: ConsoleTarget | null, paused?:boolean) => request('/api/ingestion/dataset-health',
  {...(target === null ? {} : {target}), ...(paused === undefined ? {} : {method:'PATCH', body:JSON.stringify({paused})})}, validateDatasetHealth);

/** Scope is the workspace binding, not the set of hosts this endpoint happens to enumerate. */
export function DatasetRows({health, hosts}: {health: Health; hosts?: readonly string[]}) {
  const {t,i18n} = useTranslation();
  return <>{health.hosts.filter(row => hosts === undefined || hosts.includes(row.host)).map(row => {
    const count = health.counts?.find(c => c.host === row.host);
    return <div key={row.host} data-testid={`dataset-host-${row.host}`}>
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1"><strong>{t(`pages.ingestionStatus.host.${row.host}`, {defaultValue: row.host})}</strong><span className="text-ink-3">{t(row.enabled ? 'pages.ingestionStatus.datasetOn' : health.paused ? 'pages.ingestionStatus.datasetPaused' : 'pages.ingestionStatus.datasetOff')}</span>
        <span>{health.counts === null ? t('pages.ingestionStatus.datasetUnread') :
          count === undefined && !row.enabled ? t('pages.ingestionStatus.datasetNotRecorded') :
          t('pages.ingestionStatus.datasetCounts',{sessions:count?.sessions ?? 0, opportunities:count?.opportunities ?? 0})}</span>
        {count?.latest && <span className="text-ink-3">{t('pages.ingestionStatus.datasetLatest')}: {formatDate(count.latest,i18n.language,{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})}</span>}
      </p>
      {!row.enabled && !health.paused && <>
        <p className="text-ink-3">{t(row.reason === 'host_not_in_authorized_scope' ? 'pages.ingestionStatus.datasetNotAuthorized' : 'pages.ingestionStatus.datasetCheckSettings')}</p>
        <TechnicalDetails testId={`dataset-reason-${row.host}`}><TechnicalRow label={t('pages.ingestionStatus.reason')} value={row.reason} /></TechnicalDetails>
      </>}
    </div>;
  })}</>;
}

export function DatasetHealth() {
  const {t} = useTranslation();
  const {target, impliedTarget, hostKind} = useConsoleTargetState();
  const viewing = target ?? impliedTarget;
  const hosts = viewing?.hostKinds.filter(host => target !== null || hostKind === null || host === hostKind);
  const [health,setHealth] = useState<Health | null>();
  const [saving,setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void read(viewing).then(r => { if (current) setHealth(r.success ? r.data : null); });
    return () => { current = false; };
  },[viewing?.workspaceRef, viewing?.bindingRevision]);
  if (health === undefined) return <p>{t('common.loading')}</p>;
  if (health === null) return <p role="alert">{t('pages.ingestionStatus.datasetError')}</p>;
  return <section className="my-4 rounded-lg border border-line p-4 text-sm space-y-2" data-testid="dataset-health">
    <div className="flex justify-between items-center">
      <h3>{t('pages.ingestionStatus.datasetTitle')}</h3>
      <Button size="sm" variant="outline" disabled={saving || !health.writable} onClick={async () => {
        setSaving(true);
        const response = await read(viewing, !health.paused);
        setHealth(response.success ? response.data : null);
        setSaving(false);
      }}>{t(health.paused ? 'pages.ingestionStatus.datasetResume' : 'pages.ingestionStatus.datasetPause')}</Button>
    </div>
    <p className="text-ink-3">{t('pages.ingestionStatus.datasetHint')}{viewing && ' ' + t('pages.ingestionStatus.datasetAffectedHosts',{hosts:viewing.hostKinds.map(host=>t(`pages.ingestionStatus.host.${host}`,{defaultValue:host})).join(' / ')})}</p>
    <DatasetRows health={health} hosts={hosts} />
    {health.overridden && <p>{t('pages.ingestionStatus.datasetOverride')}</p>}
  </section>;
}
