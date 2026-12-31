import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { cn } from "../../../lib/utils.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { fetchAdaptiveActivation, saveProviderCredential, updateAdaptiveActivation } from "../../api.js";
import type { AdaptiveActivationViewData, AdaptiveActivationHostData, AdaptiveInjectionRecordData } from "../../utils/validators.js";

/**
 * Adaptive Activation entry — append-only, workspace- AND host-scoped.
 * PRI-1127: the same card now selects a WorkBuddy workspace's host. Every
 * value is either the persisted config of THIS workspace, the SAME candidate
 * read the runtime assembly uses, or a recorded injection fact of THIS host.
 * A toggle writes ONLY the selected host's existing switch; the Console never
 * claims delivery — that is confirmed by independent model-request evidence.
 */

type LastResultKind =
  | "appended"
  | "skipped"
  | "abstain"
  | "failed"
  | "selected_not_applied"
  | "setup"
  | "background_ready"
  | "background_no_opportunity"
  | "background_pending"
  | "background_failed";

function classifyLastResult(record: AdaptiveInjectionRecordData): LastResultKind {
  if (record.appendedActivationId !== null) return "appended";
  if (record.resultCode.startsWith("needs_setup:")) return "setup";
  // PRI-1196: background outcomes are distinct facts — a selected principle
  // that never reached a later in-turn request is NOT an append, and a
  // background skip did score, so it must not read as "not scored".
  if (record.resultCode === "selected:background_ready") return "background_ready";
  if (record.resultCode.startsWith("skipped:background_")) return "background_no_opportunity";
  // A replayed UserPromptSubmit for the same turn is benign: the first
  // selector is already running, so the turn is still "pending", not failed.
  if (record.resultCode === "background:already_started") return "background_pending";
  if (record.resultCode === "background:spawned") return "background_pending";
  if (record.resultCode.startsWith("background:")) return "background_failed";
  if (record.resultCode.startsWith("skipped:")) return "skipped";
  if (record.resultCode.startsWith("selected:")) return "selected_not_applied";
  if (record.scored) return "abstain";
  return "failed";
}

export function AdaptiveActivationSection() {
  const { t } = useTranslation();
  const [view, setView] = useState<AdaptiveActivationViewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("");
  const [keyInput, setKeyInput] = useState<string>("");
  const [savingKey, setSavingKey] = useState(false);
  // The ONE host this card is scoped to. Default keeps the original Codex card
  // (and its transport contract) intact; switching re-reads that host's state.
  const [host, setHost] = useState<AdaptiveActivationHostData>("codex");
  // Review fix: a host switch changes `host` immediately but the view is
  // asynchronous. Without a sequence number a slow earlier response could
  // overwrite the newer host's view (and show the wrong switch).
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    const result = await fetchAdaptiveActivation(host === "codex" ? undefined : host);
    if (seq !== requestSeq.current) return; // stale response from another host
    if (result.success && result.data) {
      setView(result.data);
    } else {
      setView(null);
    }
    setLoading(false);
  }, [host]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Switch host WITHOUT ever rendering the previous host's switch state. */
  const selectHost = useCallback((next: AdaptiveActivationHostData) => {
    if (next === host || pending) return;
    setLoading(true);
    setView(null);
    setSelectedPresetId("");
    setKeyInput("");
    setHost(next);
  }, [host, pending]);

  const mutate = useCallback(
    async (payload: {
      sharedModelId?: string;
      contextServiceId?: string;
      enabled?: boolean;
      service?: "decisions-openrouter-respan";
      catalogProvider?: string;
      model?: string;
      timing?: "sync" | "background";
      sendPrincipleContext?: boolean;
    }) => {
      // Defensive: never issue a write from a stale/partially loaded view.
      if (loading || pending || view === null) return;
      setPending(true);
      // Codex is the backend default and is sent WITHOUT a host field so the
      // original Codex contract is byte-for-byte unchanged (PRI-1196 safe).
      // WorkBuddy writes carry the explicit host; no other switch is touched.
      const result = await updateAdaptiveActivation(host === "codex" ? payload : { ...payload, host });
      setPending(false);
      if (!result.success) {
        toast.error(result.error ?? t("pages.settings.adaptiveActivation.errorSave"), {
          description: result.nextAction,
        });
        return;
      }
      if (result.data) setView(result.data);
      if (payload.sharedModelId) setSelectedPresetId("");
      toast.success(t("pages.settings.adaptiveActivation.saveOk"));
    },
    [t, host, loading, pending, view],
  );

  const handleSaveKey = useCallback(
    async (envName: string) => {
      const trimmed = keyInput.trim();
      if (!trimmed || savingKey) return;
      setSavingKey(true);
      const result = await saveProviderCredential(envName, trimmed);
      setSavingKey(false);
      if (!result.success) {
        toast.error(result.error ?? t("pages.settings.adaptiveActivation.keySaveFailed"));
        return;
      }
      setKeyInput("");
      toast.success(t("pages.settings.adaptiveActivation.keySaved"));
      await load();
    },
    [keyInput, savingKey, t, load],
  );

  const a11y = (key: string) => t(`pages.settings.adaptiveActivation.${key}`);

  if (loading) {
    return (
      <section className="mb-8" aria-labelledby="section-adaptive-activation">
        <SectionTitle id="section-adaptive-activation">{a11y("title")}</SectionTitle>
        <div className="bg-panel border border-line rounded-[6px] p-5 text-ink-4 text-[12px]">
          {a11y("loading")}
        </div>
      </section>
    );
  }

  if (view === null) {
    return (
      <section className="mb-8" aria-labelledby="section-adaptive-activation">
        <SectionTitle id="section-adaptive-activation">{a11y("title")}</SectionTitle>
        <div className="bg-panel border border-line rounded-[6px] p-5">
          <p className="text-ink-3 text-body mb-3">{a11y("loadFailed")}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="text-[12px] text-gov underline underline-offset-2"
          >
            {a11y("retry")}
          </button>
        </div>
      </section>
    );
  }

  const { service, candidates, lastRecord, evidence } = view;
  // Older (Codex-only) responses carry just `codex`; derive the same shape so
  // this card never invents a second truth or reads another host's state.
  const active = view.host ?? {
    kind: "codex" as const,
    integrationEnabled: undefined,
    flag: "host.codex.adaptive_activation",
    enabled: view.codex.enabled,
    serviceConfigured: view.codex.serviceConfigured,
    saved: view.codex.saved,
  };
  const lastRound = view.lastRound ?? (lastRecord === null ? null : {
    runId: lastRecord.runId,
    appendedActivationId: lastRecord.appendedActivationId,
    appendedPrincipleText: null as string | null,
    activationIds: lastRecord.activationIds,
    independentRequestSent: lastRecord.scored,
  });
  const hostDisabled = active.kind === "workbuddy" && active.integrationEnabled === false;
  const replacementMode = view.replaceableActivationIds.length > 0;
  const blocked = candidates.blockingWarnings.length > 0;
  // Only a PROVEN absence of evidence may be described as "no host call yet".
  // `unknown` must never fall into this branch.
  const noOpportunity = active.saved
    && !replacementMode
    && !blocked
    && candidates.validCount > 0
    && evidence.status === "not_observed";
  const evidenceUnknown = evidence.status === "unknown";

  const emptyReasonKey =
    candidates.emptyState === "prompt_disabled"
      ? "reasonPromptDisabled"
      : candidates.emptyState === "db_missing"
        ? "reasonDbMissing"
        : candidates.emptyState === "read_failed"
          ? "reasonReadFailed"
          : "reasonZero";

  const lastKind = lastRecord === null ? null : classifyLastResult(lastRecord);
  const shared = view.sharedModelState;
  const sharedServiceLocked = shared === undefined && active.serviceConfigured && view.otherHostAaEnabled.length > 0;
  const presets = view.availablePresets ?? [];
  const activePreset = presets.find((p) => p.id === selectedPresetId)
    ?? presets.find((p) => p.id.startsWith("shared:"))
    ?? presets.find((p) => p.model === service.model && p.endpoint === service.endpoint)
    ?? presets.find((p) => p.credentialReady)
    ?? presets[0];
  const showingCurrent = active.serviceConfigured && !selectedPresetId;
  const displayEndpoint = showingCurrent ? service.endpoint : (activePreset?.endpoint ?? service.endpoint);
  const displayModel = showingCurrent ? service.model : (activePreset?.model ?? service.model);
  const displayApiKeyEnv = showingCurrent ? service.apiKeyEnv : (activePreset?.apiKeyEnv ?? service.apiKeyEnv);
  const displayCredentialReady = showingCurrent
    ? service.credentialSeenInConsoleProcess
    : (activePreset?.credentialReady ?? service.credentialSeenInConsoleProcess);

  return (
    <section className="mb-8" aria-labelledby="section-adaptive-activation" data-testid="adaptive-activation-section">
      <SectionTitle id="section-adaptive-activation">{a11y("title")}</SectionTitle>
      <div className="bg-panel border border-line rounded-[6px] p-5">
        <p className="text-ink-3 text-body leading-relaxed mb-4">{a11y("intro")}</p>

        {/* Workspace of record — the whole card is scoped to this path. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-3" data-testid="adaptive-scope">
          <span className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase">
            {a11y("workspaceLabel")}
          </span>
          <span className="font-mono text-[12px] text-ink-2 break-all" data-testid="adaptive-workspace">
            {view.workspaceDir}
          </span>
        </div>

        {/* Host of record (PRI-1127): switching re-reads ONLY that host's
            switch and injection events for THIS workspace. */}
        <div className="flex flex-wrap items-center gap-2 mb-4" data-testid="adaptive-host-picker">
          <span className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase">
            {a11y("hostLabel")}
          </span>
          {(["codex", "workbuddy", "openclaw"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              aria-pressed={host === kind}
              data-testid={`adaptive-host-${kind}`}
              disabled={pending || loading}
              onClick={() => selectHost(kind)}
              className={cn(
                "inline-flex items-center rounded-[4px] px-2.5 py-1 font-mono text-[11px]",
                host === kind ? "bg-gov text-paper" : "border border-line text-ink-3 hover:bg-line/40",
              )}
            >
              {kind === "codex"
                ? a11y("hostCodex")
                : kind === "workbuddy"
                  ? a11y("hostWorkbuddy")
                  : a11y("hostOpenclaw")}
            </button>
          ))}
          <span className="font-mono text-[11px] text-ink-4 break-all" data-testid="adaptive-host-flag">
            {active.flag}
          </span>
          <span className="text-ink-4 text-[11px]" data-testid="adaptive-host-note">
            {a11y("hostSwitchNote")}
          </span>
        </div>

        {/* Layer 1: the one thing that needs attention now. */}
        <div className="border border-line rounded-[4px] p-4 mb-4" data-testid="adaptive-priority">
          <div className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase mb-2">
            {a11y("priorityLabel")}
          </div>
          {hostDisabled ? (
            <p className="text-ink-3 text-body leading-relaxed" data-testid="adaptive-host-disabled">
              {a11y("workbuddyHostDisabled")}
            </p>
          ) : replacementMode ? (
            <>
              <div className="text-ink text-sm font-medium mb-1">{a11y("statusReplacement")}</div>
              <p className="text-ink-3 text-body leading-relaxed">{a11y("replacementBody")}</p>
              <p className="font-mono text-[11px] text-ink-4 mt-2 break-all">
                {view.replaceableActivationIds.join(", ")}
              </p>
            </>
          ) : blocked ? (
            <>
              <div className="text-ink text-sm font-medium mb-1">{a11y("statusBlocked")}</div>
              <p className="text-ink-3 text-body leading-relaxed">{a11y("blockedBody")}</p>
              <ul className="mt-2 space-y-1">
                {candidates.blockingWarnings.slice(0, 3).map((warning) => (
                  <li key={warning} className="font-mono text-[11px] text-ink-4 break-all">
                    {warning}
                  </li>
                ))}
              </ul>
              <Link to="/activation" className="inline-block mt-2 text-[12px] text-gov underline underline-offset-2">
                {a11y("goActivation")}
              </Link>
            </>
          ) : candidates.validCount === 0 ? (
            <>
              <div className="text-ink text-sm font-medium mb-1">{a11y("statusNoPrinciples")}</div>
              <p className="text-ink-3 text-body leading-relaxed">{a11y(emptyReasonKey)}</p>
              <Link to="/principles" className="inline-block mt-2 text-[12px] text-gov underline underline-offset-2">
                {a11y("goPrinciples")}
              </Link>
            </>
          ) : evidenceUnknown ? (
            <>
              <div className="text-ink text-sm font-medium mb-1" data-testid="adaptive-status-unknown">
                {a11y("statusEvidenceUnknown")}
              </div>
              <p className="text-ink-3 text-body leading-relaxed">{a11y("evidenceUnknownBody")}</p>
              <ul className="mt-2 space-y-1 text-[12px] text-ink-3">
                <li>{a11y("evidenceUnknownCheckLogs")}</li>
                <li>{a11y("evidenceUnknownRerun")}</li>
              </ul>
              <button
                type="button"
                onClick={() => void load()}
                className="mt-2 text-[12px] text-gov underline underline-offset-2"
              >
                {a11y("retry")}
              </button>
            </>
          ) : noOpportunity ? (
            <>
              <div className="text-ink text-sm font-medium mb-1">{a11y("statusNoOpportunity")}</div>
              <p className="text-ink-3 text-body leading-relaxed">{a11y("noOpportunityBody")}</p>
            </>
          ) : (
            <>
              <div className="text-ink text-sm font-medium mb-1">{a11y("statusHealthy")}</div>
              <p className="text-ink-3 text-body leading-relaxed">
                {t("pages.settings.adaptiveActivation.countAvailable", { count: candidates.validCount })}
              </p>
            </>
          )}
        </div>

        {/* Switch — the SAME existing, per-host AA flag. A toggle writes ONLY
            the selected host's switch, never a neighbour or the shared service. */}
        <div className="flex items-center justify-between gap-4 mb-4">
          <div className="min-w-0">
            <label htmlFor="adaptive-activation-toggle" className="block text-sm font-medium text-ink">
              {a11y("switchLabel")}
            </label>
            <p className="text-ink-3 text-body leading-relaxed mt-1">{a11y("switchHint")}</p>
          </div>
          <button
            id="adaptive-activation-toggle"
            type="button"
            role="switch"
            aria-checked={active.enabled}
            aria-label={a11y("switchLabel")}
            disabled={pending || loading || ((replacementMode || hostDisabled) && !active.enabled)}
            onClick={() => void mutate({ enabled: !active.enabled })}
            className={cn(
              "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed",
              active.enabled ? "bg-gov" : "bg-line",
            )}
          >
            <span
              className={cn(
                "inline-block h-4 w-4 transform rounded-full bg-paper transition-transform",
                active.enabled ? "translate-x-6" : "translate-x-1",
              )}
            />
          </button>
        </div>

        {/* Timing — the SAME switch/service, two explicit moments. */}
        {host === "codex" && (
          <div className="border border-line rounded-[4px] p-4 mb-4" data-testid="adaptive-timing">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-ink">{a11y("timingLabel")}</div>
                <p className="text-ink-3 text-body leading-relaxed mt-1">{a11y("timingHint")}</p>
              </div>
              <div
                role="radiogroup"
                aria-label={a11y("timingLabel")}
                className="inline-flex rounded-[4px] border border-line p-0.5 shrink-0"
              >
                {(["sync", "background"] as const).map((option) => {
                  const active = view.codex.timing === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`adaptive-timing-${option}`}
                      disabled={pending || replacementMode || !view.codex.serviceConfigured}
                      onClick={() => {
                        if (!active) void mutate({ timing: option });
                      }}
                      className={cn(
                        "rounded-[3px] px-3 py-1.5 text-[12px] transition-colors disabled:opacity-50 disabled:cursor-not-allowed",
                        active ? "bg-gov text-paper" : "text-ink-3 hover:bg-line/40",
                      )}
                    >
                      {a11y(option === "sync" ? "timingSync" : "timingBackground")}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="text-ink-4 text-[11px] leading-relaxed mt-2">
              {view.codex.timing === "sync" ? a11y("timingSyncHint") : a11y("timingBackgroundHint")}
            </p>
            {!view.codex.serviceConfigured && (
              <p className="text-ink-3 text-[11px] leading-relaxed mt-1" data-testid="adaptive-timing-needs-service">
                {a11y("timingNeedsService")}
              </p>
            )}
          </div>
        )}

        {/* Saved ≠ observed: two separate facts, never conflated. */}
        <div className="grid gap-2 mb-4 text-[12px]" data-testid="adaptive-evidence-split">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "inline-flex items-center rounded-[2px] px-[7px] py-1 font-mono text-eyebrow uppercase",
                active.saved ? "bg-green text-ink" : "bg-line text-ink-3",
              )}
              data-testid="adaptive-saved"
            >
              {a11y("savedLabel")}
            </span>
            <span className="text-ink-3">{active.saved ? a11y("savedYes") : a11y("savedNo")}</span>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "inline-flex items-center rounded-[2px] px-[7px] py-1 font-mono text-eyebrow uppercase",
                evidence.status === "observed"
                  ? "bg-green text-ink"
                  : evidence.status === "not_observed"
                    ? "bg-amber text-ink"
                    : "bg-danger text-paper",
              )}
              data-testid="adaptive-observed"
              data-evidence-status={evidence.status}
            >
              {a11y("observedLabel")}
            </span>
            <span className="text-ink-3" data-testid="adaptive-observed-text">
              {evidence.status === "observed"
                ? a11y("observedYes")
                : evidence.status === "not_observed"
                  ? a11y("observedNo")
                  : a11y("observedUnknown")}
            </span>
          </div>
          <p className="text-ink-4 text-[11px] leading-relaxed">{a11y("observedNote")}</p>
          {evidence.reason === "observed_partial" && (
            <p className="text-ink-3 text-[11px] leading-relaxed" data-testid="adaptive-evidence-partial">
              {t("pages.settings.adaptiveActivation.evidencePartial", { count: evidence.parseFailures })}
            </p>
          )}
        </div>

        {/* Project context toggle (sendPrincipleContext). */}
        {active.serviceConfigured && (
          <div className="flex items-center justify-between gap-4 border border-line rounded-[4px] p-4 mb-4" data-testid="adaptive-context">
            <div className="min-w-0">
              <label htmlFor="adaptive-context-toggle" className="block text-sm font-medium text-ink">
                {a11y("contextLabel")}
              </label>
              <p className="text-ink-3 text-body leading-relaxed mt-1">{a11y("contextHint")}</p>
            </div>
            <button
              id="adaptive-context-toggle"
              type="button"
              role="checkbox"
              aria-checked={view.sendPrincipleContext === true}
              aria-label={a11y("contextLabel")}
              data-testid="adaptive-context-toggle"
              disabled={pending || loading}
              onClick={() => void mutate({
                sendPrincipleContext: view.sendPrincipleContext !== true,
                ...(view.sendPrincipleContext !== true && shared === "selected"
                  ? { contextServiceId: presets.find(p => p.id.startsWith("shared:"))?.id } : {}),
              })}
              className={cn(
                "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed",
                view.sendPrincipleContext === true ? "bg-gov" : "bg-line",
              )}
            >
              <span
                className={cn(
                  "inline-block h-4 w-4 transform rounded-full bg-paper transition-transform",
                  view.sendPrincipleContext === true ? "translate-x-6" : "translate-x-1",
                )}
              />
            </button>
          </div>
        )}

        {/* Decision service — auto-discovered or catalog preset, workspace-scoped, inline key setup. */}
        <div className="border border-line rounded-[4px] p-4 mb-4" data-testid="adaptive-service">
          <div className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase mb-2">
            {shared === undefined ? a11y("serviceTitle") : a11y("sharedModelTitle")}
          </div>
          <p className="text-ink-3 text-body leading-relaxed mb-3">{a11y("serviceBody")}</p>
          {shared !== undefined && <p data-testid="adaptive-model-scope" className="text-sm mb-3">{a11y(shared === "selected" ? "sharedModelSelected" : shared === "invalid" ? "sharedModelInvalid" : "sharedModelUnselected")}</p>}
          {!active.serviceConfigured && view.autoDiscovered && (
            <div className="rounded-[4px] bg-green/15 border border-green/40 p-3 mb-3 text-[12px]" data-testid="adaptive-auto-discovered">
              <div className="font-medium text-ink mb-1">{a11y("autoDiscoveredTitle")}</div>
              <p className="text-ink-3 leading-relaxed">
                {t("pages.settings.adaptiveActivation.autoDiscoveredBody", {
                  env: view.autoDiscovered.apiKeyEnv,
                  model: view.autoDiscovered.model,
                })}
              </p>
            </div>
          )}
          {(shared !== undefined || !active.serviceConfigured) && presets.length > 1 && (
            <div className="mb-3">
              <label htmlFor="adaptive-preset-select" className="block text-[12px] text-ink-4 mb-1">
                {a11y("presetLabel")}
              </label>
              <select
                id="adaptive-preset-select"
                data-testid="adaptive-preset-select"
                value={activePreset?.id ?? ""}
                disabled={pending || loading || (shared === undefined && replacementMode)}
                onChange={(e) => setSelectedPresetId(e.target.value)}
                className="w-full rounded-[4px] border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink"
              >
                {presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label} — {preset.credentialReady ? a11y("presetReady") : a11y("presetNeedsKey")}
                  </option>
                ))}
              </select>
            </div>
          )}
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-[12px] mb-3">
            <dt className="text-ink-4">{a11y("serviceEndpoint")}</dt>
            <dd className="font-mono text-ink-2 break-all">{displayEndpoint}</dd>
            <dt className="text-ink-4">{a11y("serviceModel")}</dt>
            <dd className="font-mono text-ink-2 break-all">{displayModel}</dd>
            <dt className="text-ink-4">{a11y("serviceProvider")}</dt>
            <dd className="font-mono text-ink-2">{(showingCurrent ? service.provider : activePreset?.catalogProvider) ?? "—"}</dd>
            <dt className="text-ink-4">{a11y("serviceKeyEnv")}</dt>
            <dd className="font-mono text-ink-2">{displayApiKeyEnv}</dd>
          </dl>
          {sharedServiceLocked && (
            <p className="text-ink-3 text-[12px] leading-relaxed mb-3" data-testid="adaptive-shared-lock">
              {a11y("serviceSharedLock")}
            </p>
          )}
          {active.serviceConfigured && shared === undefined ? (
            <div className="text-[12px] text-ink-3">{a11y("serviceSaved")}</div>
          ) : (
            <button
              type="button"
              disabled={pending || loading || (shared === undefined && replacementMode) || !activePreset || activePreset.id.startsWith("shared:")}
              onClick={() => {
                if (shared !== undefined && activePreset) {
                  void mutate({ sharedModelId: activePreset.id });
                } else if (activePreset && activePreset.catalogProvider !== null) {
                  void mutate({ catalogProvider: activePreset.catalogProvider, model: activePreset.model });
                } else {
                  void mutate({ service: "decisions-openrouter-respan" });
                }
              }}
              className="inline-flex items-center rounded-[4px] border border-line px-3 py-1.5 text-[12px] text-ink hover:bg-line/40 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {a11y(shared === undefined ? "serviceSave" : "sharedModelSave")}
            </button>
          )}
          <p className="text-ink-4 text-[11px] mt-2">
            {displayCredentialReady
              ? a11y("credentialSeen")
              : a11y("credentialNotSeen")}
          </p>
          {!displayCredentialReady && (
            <div className="mt-3 pt-3 border-t border-line/60" data-testid="adaptive-inline-key-form">
              <label htmlFor="adaptive-inline-key-input" className="block text-[11px] text-ink-3 mb-1.5">
                {a11y("keyInputLabel")}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="adaptive-inline-key-input"
                  type="password"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder={t("pages.settings.adaptiveActivation.keyInputPlaceholder", { env: displayApiKeyEnv })}
                  disabled={savingKey || pending}
                  className="flex-1 min-w-[200px] rounded-[4px] border border-line bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
                />
                <button
                  type="button"
                  disabled={savingKey || pending || keyInput.trim().length === 0}
                  onClick={() => void handleSaveKey(displayApiKeyEnv)}
                  className="inline-flex items-center rounded-[4px] bg-gov px-3 py-1.5 text-[12px] text-paper disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {a11y("keySave")}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* What actually leaves the process — and when. */}
        <div className="border border-line rounded-[4px] p-4 mb-4" data-testid="adaptive-outbound">
          <div className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase mb-2">
            {a11y("dataTitle")}
          </div>
          <p className="text-ink-3 text-body leading-relaxed">{a11y("dataBody")}</p>
        </div>

        {/* Last recorded turn. */}
        <div className="border border-line rounded-[4px] p-4 mb-4" data-testid="adaptive-last">
          <div className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase mb-2">
            {a11y("lastTitle")}
          </div>
          {lastRecord === null || lastKind === null ? (
            <div className="text-ink-3 text-[12px]" data-testid="adaptive-last-empty">
              {a11y("lastEmpty")}
            </div>
          ) : (
            <>
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-[12px]">
              <dt className="text-ink-4">{a11y("lastTime")}</dt>
              <dd className="font-mono text-ink-2">{lastRecord.ts ?? "—"}</dd>
              <dt className="text-ink-4">{a11y("lastResult")}</dt>
              <dd className="text-ink-2">
                {lastKind === "appended"
                  ? a11y("lastAppended")
                  : a11y(`last_${lastKind}`)}
              </dd>
              <dt className="text-ink-4">{a11y("lastReason")}</dt>
              <dd className="font-mono text-ink-3 break-all">{lastRecord.resultCode}</dd>
              {/* PRI-1127: same-turn identity. WorkBuddy generation_id / Codex
                  turn_id — the REAL host id, never a session id or an ordinal. */}
              <dt className="text-ink-4">{a11y("lastRound")}</dt>
              <dd className="font-mono text-ink-2 break-all" data-testid="adaptive-last-run">
                {lastRound?.runId ?? "—"}
              </dd>
              {/* "已追加" is judged by the FINAL ASSEMBLY, never by a selection. */}
              <dt className="text-ink-4">{a11y("lastAssembly")}</dt>
              <dd className="text-ink-2" data-testid="adaptive-last-assembly">
                {lastRound?.appendedActivationId
                  ? t("pages.settings.adaptiveActivation.lastAssemblyAppended", { id: lastRound.appendedActivationId })
                  : a11y("lastAssemblyNative")}
              </dd>
              {lastRound?.appendedPrincipleText && (
                <>
                  <dt className="text-ink-4">{a11y("lastPrincipleText")}</dt>
                  <dd className="text-ink text-[12px] leading-relaxed" data-testid="adaptive-last-principle-text">
                    {lastRound.appendedPrincipleText}
                  </dd>
                </>
              )}
              <dt className="text-ink-4">{a11y("lastOrder")}</dt>
              <dd className="font-mono text-ink-3 break-all" data-testid="adaptive-last-order">
                {(lastRound?.activationIds ?? []).join(" → ") || "—"}
              </dd>
              <dt className="text-ink-4">{a11y("lastIndependentRequest")}</dt>
              <dd className="text-ink-2" data-testid="adaptive-last-independent-request">
                {lastRound?.independentRequestSent ? a11y("lastIndependentRequestYes") : a11y("lastIndependentRequestNo")}
              </dd>
              {lastRound?.runId === null && (
                <>
                  <dt className="text-ink-4">{a11y("lastNativeFallback")}</dt>
                  <dd className="text-ink-3">{a11y("lastNativeFallbackBody")}</dd>
                </>
              )}
            </dl>
            <p className="text-ink-4 text-[11px] leading-relaxed mt-2" data-testid="adaptive-delivery-note">
              {a11y("deliveryNote")}
            </p>
            </>
          )}
        </div>

        {/* Static example — explains the semantics without pretending to be data. */}
        <div className="border border-line rounded-[4px] p-4">
          <div className="font-mono text-[11px] tracking-[0.14em] text-ink-4 uppercase mb-2">
            {a11y("exampleTitle")}
          </div>
          <p className="text-ink-3 text-[12px] leading-relaxed mb-1">{a11y("exampleBefore")}</p>
          <p className="text-ink-3 text-[12px] leading-relaxed">{a11y("exampleAfter")}</p>
        </div>
      </div>
    </section>
  );
}
