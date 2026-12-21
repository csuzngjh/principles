/** Console update presentation: ReleaseManager decides; Installer deploys. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { sendSuccess, sendMethodNotAllowed, sendNotFound, errorMessage } from '../utils/response.js';
import { getPdHome, isExperimentInstance } from '../utils/pd-home.js';
import { appendUpdateHistory } from './update-history.js';
import type * as authorityModule from 'create-principles-disciple/update-console';

type AuthorityModule = typeof authorityModule;
type Authority = ReturnType<AuthorityModule['createReleaseManagerAuthority']>;
/**
 * The seam as this Console finds it on disk. An update swaps the runtime
 * components one by one, so a Console can start against a release-manager
 * deployed before the async factory existed. The synchronous factory is then
 * the fallback, and `await` takes its result unchanged.
 */
type AuthoritySeam = Omit<AuthorityModule, 'createReleaseManagerAuthorityAsync'> & {
  createReleaseManagerAuthorityAsync?: AuthorityModule['createReleaseManagerAuthorityAsync'];
};
const REPAIR_ACTION = 'Resolve the reported cause, or run the official installer (npx create-principles-disciple) to repair the installation, then retry.';

function appendGovernedUpdateHistory(workspaceDir: string, entry: Parameters<typeof appendUpdateHistory>[1]): void {
  try {
    appendUpdateHistory(workspaceDir, entry);
  } catch (error) {
    console.error(`[update] ReleaseManager attempt completed WITHOUT an update-history record: ${errorMessage(error)}`);
  }
}

// PRI-1101: the request budget is empirical (server/update-timeout.ts), so a
// stuck refresh can spend the full 120s before the wrapper answers. Emit one
// signal while the check is still working, so the wait is explainable instead
// of a silent hang. Diagnostic only — it never changes the response.
const CHECK_SLOW_SIGNAL_MS = 30_000;

async function checkUpdate(authority: Authority, res: ServerResponse): Promise<void> {
  const slowSignal = setTimeout(() => {
    console.warn(`[update] /check still running after ${CHECK_SLOW_SIGNAL_MS}ms — signed metadata refresh in progress`);
  }, CHECK_SLOW_SIGNAL_MS);
  // Do not keep the process alive for a diagnostic timer.
  slowSignal.unref();
  try {
    const channel = authority.installStatus?.channel ?? 'stable';
    const check = await authority.manager.check(channel);
    // PRI-833: derive the active identity from the SAME installStatus snapshot
    // the readiness gate used — no second inspect, no second identity read.
    const { installStatus } = authority;
    const activeIdentity = installStatus !== null
      && typeof installStatus.productVersion === 'string' && installStatus.productVersion.length > 0
      && typeof installStatus.releaseId === 'string' && installStatus.releaseId.length > 0
      && typeof installStatus.generation === 'number' && Number.isSafeInteger(installStatus.generation)
      ? { productVersion: installStatus.productVersion, releaseId: installStatus.releaseId, generation: installStatus.generation }
      : undefined;
    // The product version (signed active release) and the plugin package version
    // are independent version planes (RELEASE_PROCESS.md, "The three version
    // planes"): the installer ships the plugin payload while the product version
    // advances on its own cadence. Comparing them is a false alarm on every
    // healthy installation, so this check reports only the active-release identity.
    // PRI-848 (SPEC §12.1): one explicit state per check. A policy refusal is
    // `update_blocked` — the candidate EXISTS but a specific problem must be
    // resolved — never "up to date".
    const { decision } = check;
    const state = !decision.allowed
      ? 'update_blocked' as const
      : decision.direction === 'reinstall' ? 'up_to_date' as const : 'update_available' as const;
    sendSuccess(res, {
      state,
      hasUpdate: decision.allowed && decision.direction !== 'reinstall',
      currentVersion: installStatus?.productVersion ?? 'unknown',
      latestVersion: check.candidate?.productVersion ?? '',
      channel,
      checkedAt: new Date().toISOString(),
      ...(activeIdentity !== undefined ? { versionSource: 'active-release' as const } : {}),
      ...(!decision.allowed ? { reason: decision.reason, message: decision.message } : {}),
    });
  } finally {
    clearTimeout(slowSignal);
  }
}

/**
 * PRI-850 (SPEC v0.3 §6.1, ADR-0024 §6): apply is carried by the deployed
 * bootstrap EXECUTOR process, not by this Console process. The route spawns
 * the executor detached, hands it the caller-pinned transaction id, and
 * responds as soon as the transaction journal appears — the update then
 * survives Console death and the page tracks it via the transaction endpoint
 * (SPEC §12.1 continuation contract).
 */
async function applyFullUpdate(authority: Authority, res: ServerResponse, workspaceDir: string): Promise<void> {
  const layout = await import('create-principles-disciple/update-console');
  const pdHomePaths = layout.resolvePdHomePaths(getPdHome().pdHome);
  const entryPath = path.join(pdHomePaths.bootstrapExecutorDir, 'dist', 'bootstrap-entry.js');

  // Readiness already re-verified the registration digest, but the route owns
  // the spawn-level guard: no executor file → repair next action (this is the
  // pre-PRI-850 install shape).
  if (!fs.existsSync(entryPath)) {
    appendGovernedUpdateHistory(workspaceDir, {
      fromVersion: authority.installStatus?.productVersion ?? 'unknown',
      toVersion: authority.installStatus?.productVersion ?? 'unknown',
      success: false, kind: 'refusal', authority: 'release-manager',
      reason: 'bootstrap_not_registered',
      nextAction: 'Run the official installer (npx create-principles-disciple repair-update-chain) to deploy the update executor, then retry.',
    });
    sendSuccess(res, {
      success: false,
      refusal: true,
      state: 'update_blocked',
      reason: 'bootstrap_not_registered',
      message: 'The update executor is not deployed on this installation.',
      requiresRestart: false,
      nextAction: 'Run the official installer (npx create-principles-disciple repair-update-chain) to deploy the update executor, then retry.',
    });
    return;
  }

  const fromVersion = authority.installStatus?.productVersion ?? 'unknown';
  const transactionId = `update-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-'));
  const requestFile = path.join(probeDir, 'request.json');
  const resultFile = path.join(probeDir, 'result.json');
  fs.writeFileSync(requestFile, `${JSON.stringify({ op: 'apply', workspaceDir, transactionId })}\n`, 'utf8');

  const journalPath = path.join(pdHomePaths.transactionsDir, `${transactionId}.jsonl`);
  let childError: Error | undefined;
  // Literal executable + argv array, no shell (PRI-569 hardening style). The
  // executor entry is a locally resolved file under ~/.pd/bootstrap.
  const child = spawn('node', [entryPath, '--request-file', requestFile, '--result-file', resultFile], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', (error) => { childError = error; });
  child.unref();

  // The journal is the continuation record: as soon as `planned` lands, the
  // update is officially in flight and this response can return. The window
  // is env-tunable so tests (and slow disks) can adjust it.
  const acceptanceWindowRaw = Number.parseInt(process.env.PD_UPDATE_ACCEPTANCE_WINDOW_MS ?? '', 10);
  const acceptanceWindowMs = Number.isSafeInteger(acceptanceWindowRaw) && acceptanceWindowRaw > 0 ? acceptanceWindowRaw : 20_000;
  const journalDeadline = Date.now() + acceptanceWindowMs;
  while (Date.now() < journalDeadline) {
    if (childError !== undefined) break;
    if (fs.existsSync(journalPath)) {
      sendSuccess(res, {
        success: true,
        state: 'update_in_progress',
        transactionId,
        // The console that accepted the update. The page keeps it as the
        // baseline for the release handover: by the time it can read the
        // transaction, the successor may already be the one answering, and
        // a baseline taken from the first readable poll would then be the
        // successor's own pid — something that never "changes".
        serverPid: process.pid,
        message: `Update transaction ${transactionId} accepted; the update keeps running even if this console stops.`,
        requiresRestart: false,
        nextAction: 'This page tracks the running update. Do not start another update until it finishes.',
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  // No journal: either the spawn failed, or the executor refused pre-journal
  // (e.g. a policy refusal) and wrote its structured result.
  if (fs.existsSync(resultFile)) {
    // rc-2: the result file is untrusted runtime data — validate field by
    // field instead of casting the parsed shape.
    let parsed: {
      ok?: boolean;
      reason?: string;
      message?: string;
      nextAction?: string;
      /** `apply` returns `{ok:true,result:{kind:'no_update',...}}` — a policy
       * refusal that never opens a journal. PRI-1153: surface it as a refusal
       * instead of waiting out the acceptance window. */
      result?: { kind?: string; reason?: string; note?: string; nextAction?: string };
    } = {};
    try {
      const value: unknown = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        for (const [key, val] of Object.entries(value)) {
          if (key === 'ok' && typeof val === 'boolean') parsed.ok = val;
          else if (key === 'reason' && typeof val === 'string') parsed.reason = val;
          else if (key === 'message' && typeof val === 'string') parsed.message = val;
          else if (key === 'nextAction' && typeof val === 'string') parsed.nextAction = val;
          else if (key === 'result' && typeof val === 'object' && val !== null && !Array.isArray(val)) {
            const nested: Record<string, unknown> = val;
            parsed.result = {
              ...(typeof nested.kind === 'string' ? { kind: nested.kind } : {}),
              ...(typeof nested.reason === 'string' ? { reason: nested.reason } : {}),
              ...(typeof nested.note === 'string' ? { note: nested.note } : {}),
              ...(typeof nested.nextAction === 'string' ? { nextAction: nested.nextAction } : {}),
            };
          }
        }
      }
    } catch {
      // keep the empty shape; the message below stays generic
    }
    const isNoUpdate = parsed.result?.kind === 'no_update';
    if (parsed.ok === false || isNoUpdate) {
      const refusalReason = isNoUpdate
        ? parsed.result?.reason ?? 'update_refused'
        : parsed.reason ?? 'bootstrap_executor_refused';
      const refusalMessage = isNoUpdate
        ? parsed.result?.note ?? 'The update was refused without a runtime change.'
        : parsed.message ?? 'The bootstrap executor refused the update.';
      const refusalNextAction = (isNoUpdate ? parsed.result?.nextAction : parsed.nextAction)
        ?? 'No runtime change was made. Resolve the reported cause, then retry.';
      appendGovernedUpdateHistory(workspaceDir, {
        fromVersion, toVersion: fromVersion, success: false, kind: 'refusal',
        reason: refusalReason, authority: 'release-manager',
        nextAction: refusalNextAction,
      });
      sendSuccess(res, {
        success: false,
        refusal: true,
        state: 'update_blocked',
        reason: refusalReason,
        message: refusalMessage,
        requiresRestart: false,
        nextAction: refusalNextAction,
      });
      return;
    }
  }
  const reason = childError !== undefined ? 'bootstrap_executor_spawn_failed' : 'bootstrap_executor_unresponsive';
  const detail = childError !== undefined ? childError.message : 'The executor opened no transaction within the acceptance window.';
  appendGovernedUpdateHistory(workspaceDir, {
    fromVersion, toVersion: fromVersion, success: false, kind: 'failure', authority: 'release-manager',
    reason, nextAction: 'No transaction was opened. Inspect ~/.pd/logs and retry.',
  });
  sendSuccess(res, {
    success: false,
    state: 'check_failed',
    reason,
    message: detail,
    requiresRestart: false,
    nextAction: 'No transaction was opened. Inspect ~/.pd/logs and retry.',
  });
}

// eslint-disable-next-line @typescript-eslint/max-params -- Node request/response plus route context
export async function handleUpdateRoute(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
  subPath: string,
): Promise<void> {
  if (subPath !== '/check' && subPath !== '/apply-full') {
    sendNotFound(res, `Update route not found: ${subPath}`);
    return;
  }
  if (req.method !== (subPath === '/check' ? 'GET' : 'POST')) {
    sendMethodNotAllowed(res);
    return;
  }
  res.setHeader('X-PD-Mutation-Authority', 'release-manager');
  let mod: AuthorityModule | undefined;
  let authority: Authority | undefined;
  let failure = { reason: 'installer_missing', message: 'ReleaseManager is unavailable.', nextAction: REPAIR_ACTION, transactionOpened: false };
  // PRI-872: an experiment console owns `<root>/.pd`, which is not a signed
  // install. Refuse explicitly instead of letting the readiness gate report a
  // misleading `install_state_corrupt` — and, above all, keep the real
  // installer (which stops the machine-level gateway and swaps the production
  // runtime) unreachable from a second instance.
  if (isExperimentInstance()) {
    failure = {
      reason: 'experimental_instance',
      message: 'This console is an experiment instance; product updates apply to the production installation only.',
      nextAction: 'Run the update from the production console, or install the experiment build with the official installer while PD_EXPERIMENT_ROOT points at this root.',
      transactionOpened: false,
    };
  } else {
    try {
      mod = await import('create-principles-disciple/update-console');
      // Awaited: the readiness gate re-hashes the deployed executor tree, and
      // awaiting it lets this server keep serving other requests while the
      // tree is read.
      const seam: AuthoritySeam = mod;
      const createAuthority = seam.createReleaseManagerAuthorityAsync ?? seam.createReleaseManagerAuthority;
      authority = await createAuthority({
        pdHome: getPdHome().pdHome,
        metadataBaseUrl: process.env.PD_RELEASE_METADATA_URL,
      });
      // The transport does not cancel what it times out: `asyncHandler` answers
      // 504 at its budget while this route is still awaiting the gate above.
      // Carrying on from there would START an update the page was told had
      // failed — detached, and tracked by nobody. A request that was already
      // answered, or whose caller is gone, is over: nothing below runs for it.
      if (res.writableEnded || res.destroyed) {
        console.error(`[update] ${subPath} abandoned: the request was already answered while the readiness gate ran`);
        return;
      }
      const readiness = authority.kinds[subPath === '/check' ? 'check' : 'apply-full'];
      if (!readiness.ready || authority.installStatus === null) {
        failure = { ...failure, reason: readiness.reasons.join(',') || 'install_state_corrupt', message: 'The installation is not ready for a signed release update.' };
      } else {
        if (subPath === '/check') await checkUpdate(authority, res);
        else await applyFullUpdate(authority, res, workspaceDir);
        return;
      }
    } catch (error) {
      failure = mod
        ? mod.mapReleaseManagerError(error)
        : { ...failure, message: errorMessage(error) };
    }
  }
  console.error(`[update] ${subPath} refused (${failure.reason}): ${failure.message}`);
  if (subPath === '/check') {
    // SPEC §12.1: a check that cannot complete is check_failed — it must never
    // masquerade as "no new version" (hasUpdate:false alone would do that).
    sendSuccess(res, {
      state: 'check_failed',
      hasUpdate: false, currentVersion: authority?.installStatus?.productVersion ?? 'unknown', latestVersion: '',
      error: failure.message, reason: failure.reason, nextAction: failure.nextAction,
    });
    return;
  }
  if (failure.transactionOpened) {
    appendGovernedUpdateHistory(workspaceDir, {
      fromVersion: authority?.installStatus?.productVersion ?? 'unknown', toVersion: 'failed',
      success: false, kind: 'failure', authority: 'release-manager',
      reason: failure.reason, nextAction: failure.nextAction,
    });
  }
  sendSuccess(res, { success: false, message: failure.message, reason: failure.reason, nextAction: failure.nextAction, requiresRestart: false });
}
