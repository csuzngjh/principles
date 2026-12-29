/**
 * The read scope at the top of the sidebar
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.1): "all hosts" by default,
 * with OpenClaw, Codex and WorkBuddy one tap away, and how many workspaces
 * can actually be read.
 *
 * 「全部宿主」is a READ scope: the pages below it read every readable
 * workspace and merge what they answer; a host tab narrows that to the
 * workspaces bound to one host. A tab is a host that is bound to at least one
 * target — an unbound host has no tab, because there is nothing to read.
 * What cannot be read is named here with its reason; it is never counted as
 * connected, and never shown as 0.
 *
 * The choice lives in the address bar (`?host=`), so a reload and a bookmark
 * keep it.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import { boundHostKinds, requestCatalogResample, selectConsoleTarget, selectHostKind, useConsoleTargetState } from "../../utils/console-target-store.js";
import { scopeAddress, scopeTargets, targetAddress, type ConsoleTarget } from "../../utils/console-target.js";

function rememberScope(hostKind: string | null): void {
  try {
    window.history.replaceState(null, "", scopeAddress(window.location.pathname, window.location.hash, hostKind));
  } catch {
    // The address bar is a convenience, not a record; failing to write it costs a re-tap on reload.
  }
}

/** Enters the one-target view of a workspace: the view a deep link (`?workspaceRef=`) opens. */
function enterWorkspace(target: ConsoleTarget): void {
  selectConsoleTarget(target);
  try {
    window.history.replaceState(null, "", targetAddress(window.location.pathname, window.location.hash, target.workspaceRef));
  } catch {
    // Same as above: the address bar is a convenience, not a record.
  }
}

const tabClass = (selected: boolean): string =>
  `rounded-[var(--radius-sm)] border px-2 py-1 text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40 ${
    selected ? "border-gov/40 bg-gov/10 font-medium text-ink" : "border-line/70 bg-paper-2/50 text-ink-3 hover:border-line-2 hover:text-ink"
  }`;

export function HostScopeSwitcher() {
  const { t } = useTranslation();
  const state = useConsoleTargetState();
  const catalog = state.catalog;
  if (catalog === null) return null;

  const hosts = boundHostKinds(catalog);
  const readable = scopeTargets(catalog, null);
  const unreadable = catalog.targets.filter((target) => !target.readable);
  const inTargetView = state.target !== null;
  const activeHost = inTargetView ? null : state.hostKind;
  // The workspaces the current scope reads, each a way into its one-target view.
  const covered = scopeTargets(catalog, activeHost);

  return (
    <div className="px-5 pb-3" data-testid="host-scope">
      <div className="text-caption font-mono tracking-[0.1em] uppercase text-ink-4">
        {t("components.scope.readScopeLabel")}
      </div>
      <div role="tablist" aria-label={t("components.scope.tablistLabel")} className="mt-1.5 flex flex-wrap gap-1">
        <button
          type="button"
          role="tab"
          aria-selected={!inTargetView && activeHost === null}
          data-testid="scope-tab-all"
          onClick={() => { selectHostKind(null); rememberScope(null); }}
          className={tabClass(!inTargetView && activeHost === null)}
        >
          {t("components.scope.allHosts")}
        </button>
        {hosts.map((host) => {
          const selected = !inTargetView && activeHost === host;
          const label = t(`components.consoleTarget.hosts.${host}`, { defaultValue: host });
          const bound = scopeTargets(catalog, host).length;
          return (
            <button
              key={host}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-label={t("components.scope.hostTab", { host: label, count: bound })}
              data-testid={`scope-tab-${host}`}
              onClick={() => { selectHostKind(host); rememberScope(host); }}
              className={tabClass(selected)}
            >
              {label}
            </button>
          );
        })}
      </div>
      <p className="mt-1.5 text-[11px] leading-snug text-ink-3" data-testid="host-scope-status" data-ok={readable.length} data-total={catalog.targets.length}>
        {t("components.scope.connected", { ok: readable.length, total: catalog.targets.length })}
      </p>
      {covered.length > 0 && (
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-snug text-ink-3" data-testid="host-scope-workspaces">
          <span>{t("components.scope.workspacesLabel")}</span>
          {covered.map((target) => (
            <button
              key={target.workspaceRef}
              type="button"
              onClick={() => enterWorkspace(target)}
              aria-label={t("components.consoleTarget.enterTarget", { name: target.name })}
              data-testid={`scope-workspace-${target.workspaceRef}`}
              className="max-w-full truncate rounded-[var(--radius-sm)] font-mono text-ink-2 underline decoration-line-2 underline-offset-2 hover:text-gov focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40"
            >
              {target.name}
            </button>
          ))}
        </p>
      )}
      {catalog.status === "stale" && (
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] leading-snug text-ink-3" data-testid="host-scope-stale">
          <span>{t("components.scope.staleNote")}</span>
          <button
            type="button"
            onClick={requestCatalogResample}
            className="text-gov underline underline-offset-2 hover:text-gov-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40"
          >
            {t("components.consoleTarget.refresh")}
          </button>
        </p>
      )}
      {unreadable.length > 0 && (
        <ul className="mt-1 space-y-0.5" aria-label={t("components.scope.unreadableLabel")} data-testid="host-scope-unreadable">
          {unreadable.map((target) => (
            <li key={target.workspaceRef} className="text-[11px] leading-snug text-ink-3">
              {t("components.scope.unreadableTarget", { name: target.name })}
              {target.reason ? ` — ${target.reason}` : ""}
            </li>
          ))}
        </ul>
      )}
      {!inTargetView && state.impliedTarget !== null && (
        <p className="mt-1 text-[11px] leading-snug text-ink-3" data-testid="host-scope-implied">
          {t("components.scope.pageViewsOne", { name: state.impliedTarget.name })}
        </p>
      )}
    </div>
  );
}
