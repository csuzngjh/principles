import { WORKER_OBSERVER_BUDGET_ENV } from '../services/service-host/worker-env.js';

type StatusWorker = 'codex' | 'workbuddy';

const workerTags = { codex: 'CodexWorker', workbuddy: 'WorkbuddyWorker', openclaw: 'OpenClawWorker' };

export function printWorkerContractError(
  { host, json }: { host: StatusWorker | 'openclaw'; json: boolean },
  reason: string,
  nextAction: string,
): void {
  if (json) {
    const generatedAt = new Date().toISOString();
    console.log(JSON.stringify({ generatedAt, host, error: 'cli_contract', reason, nextAction }));
  } else {
    const label = reason === 'workspace_required' ? '--workspace is required' : reason;
    console.error(`[PD:${workerTags[host]}] ${label}: ${nextAction}`);
  }
  process.exitCode = 1;
}

export function validateStatusWorkerMode(
  host: StatusWorker,
  options: { once?: boolean; status?: boolean; json?: boolean },
): boolean {
  const once = options.once === true;
  const status = options.status === true;
  if (once !== status) return true;

  if (once) {
    printWorkerContractError({ host, json: options.json === true }, 'once_and_status_mutually_exclusive',
      'Choose --once (one bounded consuming cycle) or --status (no-op scan), not both.');
  } else {
    const name = host === 'codex' ? 'Codex' : 'WorkBuddy';
    printWorkerContractError({ host, json: options.json === true }, 'mode_required',
      `The ${name} worker is bounded by design: pass --once for one cycle or --status for the no-op scan. There is no continuous mode — the PD Service Host owns triggering.`);
  }
  return false;
}

/** The coordinator-pinned launch value is a duration from child process startup, not a wall
 * clock or an entitlement. Bad explicit values fail closed for the optional
 * tail alone. A manual worker without Service Host launch metadata keeps its existing behavior. */
export function remainingObserverLaunchBudgetMs(env: Readonly<Record<string, string | undefined>> = process.env): number | undefined {
  if (env.PD_INVOCATION_SOURCE !== 'service_host') return undefined;
  const value = env[WORKER_OBSERVER_BUDGET_ENV];
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value)) return 0;
  const duration = Number(value);
  return Number.isSafeInteger(duration) ? Math.max(0, duration - performance.now()) : 0;
}
