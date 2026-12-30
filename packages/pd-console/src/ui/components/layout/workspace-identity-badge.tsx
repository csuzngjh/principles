/**
 * Always-visible answer to "which workspace am I looking at" — incident
 * 2026-12-15: the Owner watched an empty codex workspace for two months
 * because no surface named the bound workspace. Renders the workspace path
 * directly under the sidebar brand, plus a plain-language hint when the
 * workspace provably holds no conversation activity at all.
 *
 * Self-contained by design: fetches the config summary once on mount (the
 * shell's own summary fetch is not threaded into the sidebar, and a second
 * cheap read beats prop-drilling through every layout variant).
 *
 * On an aggregate instance the read scope leads
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.1): in the all-hosts scope
 * the sidebar shows the host tabs instead of one workspace — no single
 * workspace's identity stands for "all hosts". In the one-target view the
 * selected target leads: its name above the path, then its hosts and the way
 * back to all hosts and to the choice.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import { fetchConfigSummary } from "../../api.js";
import type { ConfigSummaryWorkspaceIdentity } from "../../utils/validators.js";
import { requestTargetChoice, selectHostKind, useConsoleTargetState } from "../../utils/console-target-store.js";
import { scopeAddress } from "../../utils/console-target.js";
import { HostScopeSwitcher } from "./host-scope-switcher.js";

function backToAllHosts(): void {
  selectHostKind(null);
  try {
    window.history.replaceState(null, "", scopeAddress(window.location.pathname, window.location.hash, null));
  } catch {
    // The address bar is a convenience, not a record; failing to write it costs a re-tap on reload.
  }
}

export function WorkspaceIdentityBadge() {
  const { t } = useTranslation();
  const [identity, setIdentity] = React.useState<ConfigSummaryWorkspaceIdentity | null>(null);
  // On an aggregate instance the scope decides what this badge is: the host
  // tabs of the all-hosts read scope, or the selected target's identity.
  const targetState = useConsoleTargetState();
  const aggregate = targetState.scopeMode === "aggregate";
  const allScope = aggregate && targetState.target === null;
  const aggregateTarget = aggregate ? targetState.target : null;

  React.useEffect(() => {
    if (allScope) return;
    let cancelled = false;
    fetchConfigSummary()
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.data?.workspace) {
          setIdentity(res.data.workspace);
        }
      })
      .catch(() => {
        // Identity is a witness surface: a failed read must never break the
        // shell — the badge simply stays hidden, exactly like any other
        // degraded panel in the console.
      });
    return () => {
      cancelled = true;
    };
  }, [allScope, aggregateTarget?.workspaceRef]);

  if (allScope) return <HostScopeSwitcher />;
  if (identity === null) return null;

  return (
    <div className="px-5 pb-3" data-testid="workspace-identity">
      <div className="text-caption font-mono tracking-[0.1em] uppercase text-ink-4">
        {t("components.sidebar.workspaceLabel", { defaultValue: "当前工作区" })}
      </div>
      {/* On an aggregate instance the Owner chose this workspace by name; the
          name leads and the path stays as the witness of which directory it is. */}
      {aggregateTarget !== null && (
        <div className="mt-0.5 font-mono text-[13px] font-medium leading-snug text-ink" data-testid="target-name">
          {aggregateTarget.name}
        </div>
      )}
      <div
        className={`${aggregateTarget !== null ? "text-[10px] opacity-80" : "mt-0.5 text-[11px]"} break-all font-mono leading-snug text-ink-3`}
        title={identity.dir}
      >
        {identity.dir}
      </div>
      {aggregateTarget !== null && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="target-hosts">
          <span className="text-[11px] text-ink-3">
            {t("components.consoleTarget.hostsLabel", {
              hosts: aggregateTarget.hostKinds
                .map((host) => t(`components.consoleTarget.hosts.${host}`, { defaultValue: host }))
                .join(" / "),
            })}
          </span>
          <button
            type="button"
            onClick={requestTargetChoice}
            data-testid="target-switch"
            className="text-[11px] text-gov underline underline-offset-2 hover:text-gov-2"
          >
            {t("components.consoleTarget.switchTarget")}
          </button>
          <button
            type="button"
            onClick={backToAllHosts}
            data-testid="target-back-all"
            className="text-[11px] text-gov underline underline-offset-2 hover:text-gov-2"
          >
            {t("components.scope.backToAll")}
          </button>
        </div>
      )}
      {identity.hasConversationActivity === false && (
        <div
          className="mt-1.5 rounded-[var(--radius-sm)] border border-line bg-paper-2 px-2 py-1.5 text-[11px] leading-snug text-ink-3"
          data-testid="workspace-empty-hint"
        >
          {t("components.sidebar.workspaceEmptyHint", {
            defaultValue:
              "这个工作区里还没有任何对话记录。如果你看不到预期中的数据，请检查这是否是你想查看的工作区。",
          })}
        </div>
      )}
    </div>
  );
}
