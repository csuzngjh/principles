/**
 * A page that views ONE workspace, inside the all-hosts scope
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 "「全部宿主」是读范围"):
 * what such a page shows is one workspace's own and cannot be merged — an
 * intent document, a study, a provider profile. In the all-hosts scope:
 *
 * - when exactly one workspace of the scope can be read, the page simply
 *   views it: nothing is asked, because there was nothing to pick;
 * - when several can, the Owner picks one here, and the page views it;
 * - when none can, that is said.
 *
 * The workspace the page views is named to the store for as long as the page
 * is shown (`impliedTarget`), so its own unaddressed requests reach it — and
 * nothing else's do. In the one-target view, or on a single-workspace
 * instance, the page renders as it always did.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import { useConsoleTargetState, readScopeOf, setImpliedTarget } from "../../utils/console-target-store.js";
import { Badge } from "../ui/badge.js";
import type { ConsoleTarget } from "../../utils/console-target.js";

export function RequiresTarget({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const state = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(state), [state]);
  const [picked, setPicked] = React.useState<ConsoleTarget | null>(null);

  const viewing: ConsoleTarget | null = scope.kind === "all"
    ? (scope.targets.length === 1 ? scope.targets[0] ?? null : picked !== null && scope.targets.some((target) => target.workspaceRef === picked.workspaceRef) ? picked : null)
    : null;

  React.useEffect(() => {
    if (scope.kind !== "all") return;
    setImpliedTarget(viewing);
    return () => setImpliedTarget(null);
  }, [scope.kind, viewing?.workspaceRef, viewing?.bindingRevision]);

  if (scope.kind !== "all" || viewing !== null) return <>{children}</>;

  if (scope.targets.length === 0) {
    return (
      <p className="rounded-[var(--radius-sm)] border border-line bg-paper-2/60 px-3 py-2 text-body text-ink-3" role="status" data-testid="requires-target-none">
        {t("components.scope.noWorkspaceToView")}
      </p>
    );
  }
  return (
    <section className="max-w-xl rounded-[var(--radius-md)] border border-line bg-panel p-4" aria-labelledby="requires-target-title" data-testid="requires-target-choice">
      <h2 id="requires-target-title" className="text-[14px] font-medium text-ink">
        {t("components.scope.requiresTargetTitle")}
      </h2>
      <p className="mt-1 text-[12px] leading-snug text-ink-3">{t("components.scope.requiresTargetIntro")}</p>
      <ul className="mt-3 space-y-1.5">
        {scope.targets.map((target) => (
          <li key={target.workspaceRef}>
            <button
              type="button"
              onClick={() => setPicked(target)}
              data-testid="requires-target-option"
              className="flex w-full flex-wrap items-center gap-2 rounded-[var(--radius-sm)] border border-line/70 bg-paper px-3 py-2 text-left hover:border-gov focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40"
            >
              <span className="font-mono text-[13px] font-medium text-ink">{target.name}</span>
              {target.hostKinds.map((host) => (
                <Badge key={host} variant="secondary">{t(`components.consoleTarget.hosts.${host}`, { defaultValue: host })}</Badge>
              ))}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
