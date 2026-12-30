/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1 — the per-host expandable
 * pipeline chain on 采集健康. One successful lazy fetch per panel; a failed
 * read can be retried on explicit re-expand. Every stage row carries the
 * SPEC tuple and the FIRST breakpoint is emphasized by default.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchHostChain } from '../../api-host-chain.js';
import type { HostChain, HostChainStage } from '../../../shared/host-chain-contract.js';

export function HostChainPanel({ host }: { host: 'openclaw' | 'codex' | 'workbuddy' }) {
  const { t } = useTranslation();
  const [chain, setChain] = useState<HostChain | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const onToggle = (event: React.SyntheticEvent<HTMLDetailsElement>): void => {
    if (event.currentTarget.open && !loaded) {
      setLoaded(true);
      setError(null);
      void fetchHostChain().then((result) => {
        if (result.success) setChain(result.data.chains[host]);
        else {
          setError(result.error ?? 'chain_unavailable');
          setLoaded(false);
        }
      });
    }
  };

  return (
    <details className="mt-3 border-t border-line/60 pt-3" data-testid={`host-chain-${host}`} onToggle={onToggle}>
      <summary className="cursor-pointer text-caption text-gov select-none" data-testid={`host-chain-${host}-summary`}>
        {t('pages.ingestionStatus.chain.title')}
      </summary>
      <div className="mt-2 space-y-1 text-caption leading-relaxed">
        {error !== null && (
          <p className="text-gov" data-testid={`host-chain-${host}-error`}>
            {t('pages.ingestionStatus.chain.unavailable', { defaultValue: error })}
          </p>
        )}
        {error === null && chain === null && (
          <p className="text-ink-4" data-testid={`host-chain-${host}-loading`}>{t('pages.ingestionStatus.chain.loading')}</p>
        )}
        {chain !== null && (
          <ol className="space-y-1">
            {chain.stages.map((stage, index) => (
              <HostChainRow
                key={stage.id}
                stage={stage}
                isFirstBreakpoint={chain.firstBreakpoint === index}
              />
            ))}
          </ol>
        )}
      </div>
    </details>
  );
}

function HostChainRow({ stage, isFirstBreakpoint }: { stage: HostChainStage; isFirstBreakpoint: boolean }) {
  const { t } = useTranslation();
  const stateLabel = t(`pages.ingestionStatus.chain.state.${stage.state}`);
  return (
    <li
      className={isFirstBreakpoint ? 'text-gov' : 'text-ink-2'}
      data-testid={`host-chain-stage-${stage.id}`}
      data-first-breakpoint={isFirstBreakpoint ? 'true' : undefined}
    >
      <span className="font-mono">
        {isFirstBreakpoint ? '▶ ' : '  '}
        {t(`pages.ingestionStatus.chain.stage.${stage.id}`)}
      </span>
      <span className="text-ink-4"> · {stateLabel}</span>
      {stage.scope === 'workspace' && <span className="text-ink-4"> · {t('pages.ingestionStatus.chain.workspaceScope')}</span>}
      {stage.evidenceRef !== null && <span className="text-ink-4 font-mono"> · {stage.evidenceRef}</span>}
      {stage.lastSuccessAt !== null && <span className="text-ink-4 font-mono"> · {stage.lastSuccessAt}</span>}
      {stage.reasonCode !== undefined && (
        <span className="text-gov font-mono"> · {t(`pages.ingestionStatus.chain.reason.${stage.reasonCode}`, { defaultValue: stage.reasonCode })}</span>
      )}
      {stage.nextActionCode !== undefined && (
        <span className="text-ink-4"> · {t(`pages.ingestionStatus.chain.nextAction.${stage.nextActionCode}`, { defaultValue: stage.nextActionCode })}</span>
      )}
      {stage.unverifiedHint !== undefined && (
        <span className="text-ink-4"> · {t('pages.ingestionStatus.chain.unverified')}: {stage.unverifiedHint}</span>
      )}
    </li>
  );
}
