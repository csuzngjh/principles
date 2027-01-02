/**
 * The single entry's landing decision (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §3.1.1, §4.0.2, §4.1): before any page loads, the shell asks
 * the instance which scope it serves.
 *
 * - a single-workspace instance (or one that does not say) renders the app
 *   exactly as before — nothing is addressed, nothing is asked;
 * - an aggregate instance lands in the all-hosts read scope: every page reads
 *   every readable workspace and merges what they answer. Nothing is asked,
 *   because there was nothing to pick;
 * - a deep link (`/?workspaceRef=`) enters the one-target view it names. A
 *   link that no longer resolves, or names a workspace that cannot be read,
 *   never falls back to another workspace: the Owner is told and chooses again
 *   — all hosts, or one of the listed workspaces;
 * - with nothing readable at all, the Owner is told why for each one.
 */
import * as React from "react";
import { useLocation } from "react-router-dom";
import { useScopeNavigation } from "../../utils/use-scope-navigation.js";
import { scopeKey } from "../../utils/scope-read.js";
import { useTranslation } from "react-i18next";
import type { ApiResponse } from "../../../types.js";
import { request } from "../../api-client.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";
import { StatePanel } from "../ui/state-panel.js";
import {
  decideStartupTarget,
  parseConsoleCatalog,
  parseInstanceScope,
  readRequestedHostKind,
  readRequestedTargetRef,
  scopeAddress,
  scopeTargets,
  type ConsoleCatalog,
  type ConsoleTarget,
  type StartupDecision,
} from "../../utils/console-target.js";
import {
  applyConsoleCatalog,
  getConsoleTargetState,
  readScopeOf,
  onTargetProblem,
  selectConsoleTarget,
  selectHostKind,
  setConsoleScopeMode,
  useConsoleTargetState,
} from "../../utils/console-target-store.js";

type GatePhase =
  | { readonly kind: "probing" }
  | { readonly kind: "enter" }
  | { readonly kind: "failed"; readonly reason: string; readonly nextAction?: string }
  | { readonly kind: "choose"; readonly decision: ChooseDecision };

type ChooseDecision = Extract<StartupDecision, { kind: "choose" }>;

/** How long the gate waits for the instance's first discovery sample before it says so. */
const PENDING_SAMPLE_ATTEMPTS = 20;
const PENDING_SAMPLE_INTERVAL_MS = 400;

const delay = (ms: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/** The host a link narrows the all-hosts scope to — only when some target is bound to it; an unbound host reads every host. */
function requestedScopeHost(catalog: ConsoleCatalog): string | null {
  const requested = readRequestedHostKind(window.location.search);
  return requested !== null && catalog.targets.some((target) => target.hostKinds.includes(requested)) ? requested : null;
}

function ChooseReason({ decision }: { decision: ChooseDecision }) {
  const { t } = useTranslation();
  if (decision.reason === "deep-link-unknown") {
    return <p data-testid="target-deep-link-unknown">{t("components.consoleTarget.deepLinkUnknown")}</p>;
  }
  if (decision.reason === "deep-link-unreadable" && decision.requested !== null) {
    return (
      <p data-testid="target-deep-link-unreadable">
        {t("components.consoleTarget.deepLinkUnreadable", { name: decision.requested.name })}
        {decision.requested.reason ? ` ${decision.requested.reason}` : ""}
      </p>
    );
  }
  if (decision.reason === "no-readable-target") {
    return <p data-testid="target-none-readable">{t("components.consoleTarget.noneReadable")}</p>;
  }
  if (decision.reason === "switch") {
    return <p data-testid="target-switch-requested">{t("components.consoleTarget.switchIntro")}</p>;
  }
  return <p>{t("components.consoleTarget.chooseIntro")}</p>;
}

export function ConsoleTargetGate({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const [phase, setPhase] = React.useState<GatePhase>({ kind: "probing" });
  const targetState = useConsoleTargetState();
  const refreshInFlight = React.useRef(false);
  const location = useLocation();
  const switchScope = useScopeNavigation();

  const readCatalog = React.useCallback(async (force: boolean): Promise<ApiResponse<ConsoleCatalog>> => {
    // A forced read makes the instance sample now and answers after that
    // sample; the plain read answers the current one without waiting.
    const result = await request<ConsoleCatalog>(
      force ? "/api/console/targets/refresh" : "/api/console/targets",
      force ? { method: "POST" } : undefined,
      parseConsoleCatalog,
    );
    if (result.success) applyConsoleCatalog(result.data);
    return result;
  }, []);

  // Restoring a bookmark or traversing history is not a new choice: its record
  // and router state must survive. Only an explicit change strips local IDs.
  const restore = React.useCallback((catalog: ConsoleCatalog) => {
    const decision = decideStartupTarget(catalog, readRequestedTargetRef(window.location.search));
    if (decision.kind === "choose") {
      setPhase({ kind: "choose", decision });
    } else {
      if (decision.kind === "enter") selectConsoleTarget(decision.target);
      else {
        const host = requestedScopeHost(catalog);
        selectHostKind(host);
        if (host === null && readRequestedHostKind(window.location.search) !== null) {
          window.history.replaceState(window.history.state, "", scopeAddress(window.location.pathname + window.location.search, window.location.hash, null));
        }
      }
      setPhase({ kind: "enter" });
    }
  }, []);

  React.useLayoutEffect(() => {
    const onTraverse = () => {
      const current = getConsoleTargetState();
      if (current.scopeMode !== "aggregate" || current.catalog === null) return;
      const named = readRequestedTargetRef(window.location.search);
      if (phase.kind === "enter" && !current.choiceRequested && (current.target?.workspaceRef ?? null) === named
        && (named !== null || current.hostKind === requestedScopeHost(current.catalog))) return;
      restore(current.catalog);
    };
    window.addEventListener("popstate", onTraverse);
    return () => window.removeEventListener("popstate", onTraverse);
  }, [restore, phase.kind]);

  const choose = (choice: ConsoleTarget | string | null): void => {
    switchScope(choice);
    setPhase({ kind: "enter" });
  };

  const probe = React.useCallback(async () => {
    setPhase({ kind: "probing" });
    const health = await request("/api/health");
    const scope = health.success ? parseInstanceScope(health.data) : null;
    if (scope !== "aggregate") {
      // One workspace, or an instance that does not declare a scope: the app
      // behaves as it always did and no request is addressed.
      setConsoleScopeMode(scope ?? "unknown");
      setPhase({ kind: "enter" });
      return;
    }
    setConsoleScopeMode("aggregate");
    let result = await readCatalog(false);
    // The instance samples its targets in the background; "pending" only means
    // "not yet" — until the bound below runs out, which is then said.
    for (let attempt = 0; result.success && result.data.status === "pending" && attempt < PENDING_SAMPLE_ATTEMPTS; attempt += 1) {
      await delay(PENDING_SAMPLE_INTERVAL_MS);
      result = await readCatalog(false);
    }
    if (!result.success) {
      setPhase({ kind: "failed", reason: result.error, nextAction: result.nextAction });
      return;
    }
    restore(result.data);
  }, [restore, readCatalog]);

  React.useEffect(() => {
    void probe();
  }, [probe]);

  // A later sample may drop the selected target (a binding moved, a directory
  // went away). The page that was on screen was serving it; the Owner is asked
  // again instead of being served another workspace silently — with the same
  // decision a fresh opening would make, so the reason is the true one. In the
  // all-hosts scope there is nothing to drop: it narrows by itself, and only a
  // sample with nothing readable ends it. And a switch asked for from inside
  // the app always shows the choice, whatever the address bar still names.
  React.useEffect(() => {
    if (targetState.scopeMode !== "aggregate" || targetState.catalog === null) return;
    if (targetState.choiceRequested) {
      setPhase({ kind: "choose", decision: { kind: "choose", reason: "switch", requested: null } });
      return;
    }
    if (phase.kind !== "enter" || targetState.target !== null) return;
    const decision = decideStartupTarget(targetState.catalog, readRequestedTargetRef(window.location.search));
    if (decision.kind === "choose") setPhase({ kind: "choose", decision });
  }, [phase.kind, targetState.scopeMode, targetState.target, targetState.catalog, targetState.choiceRequested]);

  // A request refused because of its target means the catalog moved: take one
  // fresh sample (never more than one at a time) and let the effect above act.
  React.useEffect(() => {
    return onTargetProblem(() => {
      if (refreshInFlight.current) return;
      refreshInFlight.current = true;
      void readCatalog(true).finally(() => {
        refreshInFlight.current = false;
      });
    });
  }, [readCatalog]);

  if (phase.kind === "probing") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-paper p-6" data-testid="console-target-gate">
        <p className="text-body text-ink-3" role="status">
          {t("components.consoleTarget.probing")}
        </p>
      </div>
    );
  }

  if (phase.kind === "failed") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-paper p-6" data-testid="console-target-gate">
        <div className="w-full max-w-xl">
          <StatePanel
            kind="unreachable"
            title={t("components.consoleTarget.failedTitle")}
            body={phase.nextAction ?? phase.reason}
            action={{ label: t("components.consoleTarget.retry"), onClick: () => { void probe(); } }}
            technical={phase.reason}
            testId="console-target-failed"
          />
        </div>
      </div>
    );
  }

  if (phase.kind === "choose") {
    const catalog = targetState.catalog;
    return (
      <div className="flex min-h-screen items-center justify-center bg-paper p-6" data-testid="console-target-gate">
        <section className="w-full max-w-xl rounded-[8px] border border-line bg-panel p-6" aria-labelledby="console-target-title">
          <h1 id="console-target-title" className="text-[18px] font-semibold text-ink">
            {t("components.consoleTarget.chooseTitle")}
          </h1>
          <div className="mt-2 text-body leading-relaxed text-ink-3">
            <ChooseReason decision={phase.decision} />
          </div>
          {catalog !== null && catalog.status === "stale" && (
            <p className="mt-3 text-[12px] text-ink-3" data-testid="target-catalog-stale">
              {t("components.consoleTarget.staleNote")}
            </p>
          )}
          {catalog !== null && catalog.status === "unavailable" && (
            <p className="mt-3 text-[12px] text-ink-3" data-testid="target-catalog-unavailable">
              {catalog.nextAction ?? t("components.consoleTarget.unavailableNote")}
            </p>
          )}
          {catalog !== null && scopeTargets(catalog, null).length > 0 && (
            <button
              type="button"
              onClick={() => choose(null)}
              data-testid="console-scope-all"
              className="mb-3 w-full rounded-[6px] border border-line bg-paper px-4 py-3 text-left hover:border-gov focus-visible:outline-2 focus-visible:outline-gov"
            >
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-medium text-ink">{t("components.scope.allHosts")}</span>
                <span className="text-[12px] text-ink-3">
                  {t("components.scope.connected", { ok: scopeTargets(catalog, null).length, total: catalog.targets.length })}
                </span>
              </span>
            </button>
          )}
          <ul className="mt-4 space-y-2" aria-label={t("components.consoleTarget.listLabel")}>
            {catalog?.targets.map((target) => {
              const label = t("components.consoleTarget.enterTarget", { name: target.name });
              return (
                <li key={target.workspaceRef}>
                  <button
                    type="button"
                    disabled={!target.readable}
                    onClick={() => choose(target)}
                    aria-label={label}
                    data-testid="console-target-option"
                    data-readable={target.readable ? "true" : "false"}
                    className="w-full rounded-[6px] border border-line bg-paper px-4 py-3 text-left hover:border-gov focus-visible:outline-2 focus-visible:outline-gov disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[14px] font-medium text-ink">{target.name}</span>
                      {target.hostKinds.map((host) => (
                        <Badge key={host} variant="secondary">{t(`components.consoleTarget.hosts.${host}`, { defaultValue: host })}</Badge>
                      ))}
                    </span>
                    {!target.readable && (
                      <span className="mt-1 block text-[12px] text-ink-3" data-testid="target-unreadable-reason">
                        {t("components.consoleTarget.unreadable")}
                        {target.reason ? ` — ${target.reason}` : ""}
                        {target.nextAction ? ` ${target.nextAction}` : ""}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="mt-4 flex flex-wrap gap-4">
            <Button
              variant="outline"
              onClick={() => { void readCatalog(true); }}
              data-testid="console-target-refresh"
            >
              {t("components.consoleTarget.refresh")}
            </Button>
          </div>
        </section>
      </div>
    );
  }

  // External-store changes may render before HashRouter commits a transition.
  // Never mount the old record against the newly selected shell target.
  if (window.history.state?.key && window.history.state.key !== location.key) return null;
  const key = scopeKey(readScopeOf({ ...targetState, impliedTarget: null }));
  return <React.Fragment key={key}>{children}</React.Fragment>;
}
