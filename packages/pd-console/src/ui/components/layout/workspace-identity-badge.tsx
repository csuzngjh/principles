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
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import { fetchConfigSummary } from "../../api.js";
import type { ConfigSummaryWorkspaceIdentity } from "../../utils/validators.js";

export function WorkspaceIdentityBadge() {
  const { t } = useTranslation();
  const [identity, setIdentity] = React.useState<ConfigSummaryWorkspaceIdentity | null>(null);

  React.useEffect(() => {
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
  }, []);

  if (identity === null) return null;

  return (
    <div className="px-5 pb-3" data-testid="workspace-identity">
      <div className="text-caption font-mono tracking-[0.1em] uppercase text-ink-4">
        {t("components.sidebar.workspaceLabel", { defaultValue: "当前工作区" })}
      </div>
      <div
        className="mt-0.5 text-[11px] font-mono text-ink-3 break-all leading-snug"
        title={identity.dir}
      >
        {identity.dir}
      </div>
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
