/**
 * The whole-workspace panels of 「生效情况」, shared by the page that views one
 * workspace and the overview that reads across workspaces
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.5 / §3.1.7 / §4.3).
 *
 * A whole-workspace control — the global pause above all rules — is always
 * ONE workspace's. Across workspaces it is shown once per workspace and acts
 * inside that workspace alone (`address`), never for every host at once; and a
 * workspace that several hosts share says so before the control is used,
 * because pausing it is not a single-host action.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "../../components/ui/button.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { pauseAllRuleCode, releaseRuleCodePause } from "../../api.js";
import type { ActivationsData } from "../../api.js";
import type { ItemSource } from "../../utils/console-target.js";
import { actingAs } from "../../utils/console-target-store.js";
import { useWorkspaceStamp } from "../../utils/scope-read.js";
import { enumLabel } from "../../utils/enum-labels.js";

export function getChannelLabel(channel: string, t: (key: string) => string): string {
  return enumLabel('channel', channel, t);
}

// Activation records carry machine action ids (`code_tool_hook_shadow_activate`,
// `prompt_activate`, …). They must never reach the Owner verbatim.
const ACTIVATION_ACTION_KEYS: Record<string, string> = {
  code_tool_hook_shadow_activate: 'pages.activation.actions.codeShadow',
  code_tool_hook_live_activate: 'pages.activation.actions.codeLive',
  prompt_activate: 'pages.activation.actions.promptLive',
  prompt_shadow_activate: 'pages.activation.actions.promptShadow',
  defer_archive_activate: 'pages.activation.actions.archive',
};

export function activationActionLabel(action: string, t: (key: string) => string): string {
  const key = ACTIVATION_ACTION_KEYS[action];
  return key ? t(key) : t('pages.activation.actions.unknown');
}

export function ActivationHeader({ t }: { t: (key: string) => string }) {
  return (
    <>
      <h1 className="text-display font-semibold tracking-tight text-ink mb-2">
        {t("pages.activation.title")}
      </h1>
      <p className="text-ink-3 text-[14px] max-w-[760px] leading-relaxed mb-7">
        {t("pages.activation.subtitle")}
      </p>
    </>
  );
}

/**
 * PRI-1210: workspace-level RuleHost enforcement state. Before this panel the
 * durable degraded marker was written but never read, so a fail-open gate
 * looked identical to a healthy workspace. `unknown` is rendered as UNKNOWN —
 * it is never folded into "normal" and never into a zero count.
 */
export function EnforcementStatusPanel({ enforcement }: { enforcement: ActivationsData['enforcement'] }) {
  const { t } = useTranslation();
  if (enforcement === undefined) {
    return (
      <div className="mt-4 border-l-2 border-amber bg-surface/60 px-3 py-2 text-body text-ink-4" data-testid="enforcement-status-unknown">
        <span className="font-medium text-ink-3">{t("pages.activation.enforcement.unknownTitle")}</span>
        <span className="mt-1 block">{t("pages.activation.enforcement.unknownNoData")}</span>
      </div>
    );
  }
  if (enforcement.state === "healthy") {
    return (
      <div className="inline-flex items-center gap-1.5 text-caption text-ink-2" data-testid="enforcement-status-healthy" role="status">
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-green" aria-hidden="true" />
        <span>{t("pages.activation.enforcement.healthy")}</span>
      </div>
    );
  }
  const degraded = enforcement.state === "degraded";
  return (
    <div
      className={`mt-4 border-l-2 px-3 py-2 text-body ${degraded ? "border-amber bg-surface/60" : "border-danger bg-surface/60"}`}
      data-testid={`enforcement-status-${enforcement.state}`}
      role="alert"
    >
      <div className={`font-medium ${degraded ? "text-amber" : "text-danger"}`}>
        {t(degraded ? "pages.activation.enforcement.degradedTitle" : "pages.activation.enforcement.unknownTitle")}
      </div>
      <div className="mt-1 text-ink-3">
        {degraded
          ? t("pages.activation.enforcement.degradedBody")
          : t("pages.activation.enforcement.unknownBody")}
      </div>
      <div className="mt-2 grid gap-1 text-[12px] text-ink-3">
        {degraded ? (
          <>
            <span>{t("pages.activation.enforcement.reason")}: {enforcement.reason}</span>
            <span>{t("pages.activation.enforcement.firstSeenAt")}: {enforcement.firstSeenAt ?? "—"}</span>
            <span>{t("pages.activation.enforcement.lastSeenAt")}: {enforcement.lastSeenAt ?? "—"}</span>
            <span>{t("pages.activation.enforcement.occurrences")}: {enforcement.occurrences ?? "—"}</span>
          </>
        ) : (
          <span>{t("pages.activation.enforcement.unreadableReason")}: {enforcement.unreadableReason}</span>
        )}
      </div>
      {enforcement.nextAction !== undefined && (
        <div className="mt-2 text-[12px] text-ink-4">{t("pages.activation.enforcement.nextAction")}: {enforcement.nextAction}</div>
      )}
      {enforcement.markerPath !== undefined && (
        <TechnicalDetails testId="enforcement-technical">
          <TechnicalRow label={t("pages.activation.enforcement.markerPath")} value={enforcement.markerPath} />
        </TechnicalDetails>
      )}
    </div>
  );
}

export interface GlobalPausePanelProps {
  state: ActivationsData['globalPause'];
  hasLiveRules: boolean;
  reload: () => Promise<void>;
  /** The workspace this panel acts in, when it is not the page's own (the overview across workspaces). */
  address?: ItemSource | null;
}

export function GlobalPausePanel({ state, hasLiveRules, reload, address = null }: GlobalPausePanelProps) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [note, setNote] = useState('');
  const viewed = useWorkspaceStamp();
  if (!state || (state.status === 'clear' && !(state.canPause && hasLiveRules))) return null;
  const release = state.status === 'paused' ? state.release : null;
  const canPause = state.status !== 'paused' && state.canPause && hasLiveRules;
  // The hosts this workspace is bound to: a pause here is every one of theirs.
  const sharedHosts = address?.workspaceHostKinds ?? viewed?.workspaceHostKinds ?? [];

  const submit = async () => {
    if (phase !== 'idle' || (!release && !canPause)) return;
    setPhase('busy');
    try {
      // Inside this one workspace, whatever scope the page is shown in.
      const result = release
        ? await actingAs(address, () => releaseRuleCodePause(release.pauseId, {
          idempotencyKey: `release-${crypto.randomUUID()}`, reasonCode: 'owner_releases_global_latch',
          expectedVersion: release.version, note,
        }))
        : await actingAs(address, () => pauseAllRuleCode({ idempotencyKey: `pause-${crypto.randomUUID()}`, reasonCode: 'owner_emergency_pause' }));
      if (!result.success || (release
        ? result.data.status !== 'released' || result.data.pauseId !== release.pauseId || result.data.version !== release.version + 1
        : result.data.status !== 'paused')) {
        setPhase('failed');
        return;
      }
      toast.success(t(release ? 'pages.activation.globalPauseReleased' : 'pages.activation.pauseAllSucceeded'));
      await reload();
      setPhase('idle');
      setNote('');
    } catch {
      setPhase('failed');
    }
  };

  if (phase === 'failed') {
    return <div role="alert" className="my-4 flex flex-wrap items-center justify-between gap-3 border-l-2 border-amber bg-surface/60 px-4 py-3 text-body text-ink">
      <p>{t('pages.activation.pauseReadAgain')}</p>
      <Button variant="outline" data-testid="activation-pause-reload" onClick={() => void reload().then(() => setPhase('idle'))}>{t('pages.activation.pauseReload')}</Button>
    </div>;
  }
  return <div className="my-4 space-y-3">
    {state.status === 'paused' ? (
      <div className="flex flex-wrap items-center justify-between gap-3 border-l-2 border-amber bg-surface/60 px-4 py-3" data-testid="activation-global-paused">
        <div>
          <p role="status" className="text-body font-medium text-ink">{t('pages.activation.globalPauseActive')}</p>
          {release ? (
            <details className="mt-1 text-body text-ink-3">
              <summary className="cursor-pointer text-gov">{t('pages.activation.pauseNote')}</summary>
              <input aria-label={t('pages.activation.pauseNote')} disabled={phase === 'busy'} value={note}
                onChange={event => setNote(event.target.value)} className="mt-2 w-full rounded border border-line bg-panel px-3 py-2 text-ink" />
            </details>
          ) : <p className="mt-1 text-body text-ink-3">{t('pages.activation.pauseOwnerRequired')}</p>}
        </div>
        {release && <Button disabled={phase === 'busy'} variant="outline" data-testid="activation-release-global"
          className="h-auto max-w-full whitespace-normal py-2" onClick={() => void submit()}>{t('pages.activation.releaseGlobalPause')}</Button>}
      </div>
    ) : state.status === 'unknown' && (
      <div role="status" className="flex flex-wrap items-center gap-3 text-body text-ink-3">
        <span>{t('pages.activation.pauseUnknown')}</span>
        <Button variant="outline" disabled={phase === 'busy'} onClick={() => void reload()}>{t('pages.activation.pauseReload')}</Button>
      </div>
    )}
    {canPause && sharedHosts.length > 1 && (
      <p className="text-caption text-ink-3" data-testid="activation-pause-shared">
        {t('pages.activation.pauseSharedWorkspace', { hosts: sharedHosts.map((host) => t(`components.consoleTarget.hosts.${host}`, { defaultValue: host })).join(' / ') })}
      </p>
    )}
    {canPause && <div className="flex justify-end"><Button disabled={phase === 'busy'} variant="destructive"
      data-testid="activation-pause-all" onClick={() => void submit()}>{t('pages.activation.pauseAll')}</Button></div>}
  </div>;
}
