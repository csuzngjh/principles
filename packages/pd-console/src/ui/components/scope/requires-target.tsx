/**
 * A page that views ONE workspace, inside the all-hosts scope
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 "「全部宿主」是读范围"):
 * what such a page shows is one workspace's own and cannot be merged — an
 * intent document, a study, a provider profile. In the all-hosts scope:
 *
 * - when exactly one workspace of the scope can be read, the page simply
 *   views it: nothing is asked, because there was nothing to pick;
 * - when several can, the Owner picks one here — or a link names it
 *   (`?workspaceRef=`) — and the page views it;
 * - when none can, that is said.
 *
 * The workspace the page views is named to the store for as long as the page
 * is shown (`impliedTarget`), so its own unaddressed requests reach it — and
 * nothing else's do. The page mounts only AFTER the store names the workspace:
 * a child's mount effects run before this component's own, so a page that
 * requests on mount would otherwise send its first request unaddressed — and
 * in the all-hosts scope that request is refused. In the one-target view, or
 * on a single-workspace instance, the page renders as it always did.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams, useLocation, useNavigate, Link } from "react-router-dom";
import { useConsoleTargetState, readScopeOf, setImpliedTarget } from "../../utils/console-target-store.js";
import { Badge } from "../ui/badge.js";
import { routeForScopeChange, withPageSource, type ConsoleTarget } from "../../utils/console-target.js";

const same = (left: ConsoleTarget | null | undefined, right: ConsoleTarget | null): boolean =>
  left !== null && left !== undefined && right !== null
  && left.workspaceRef === right.workspaceRef && left.bindingRevision === right.bindingRevision;

export function RequiresTarget({ children, choiceLayout = (content) => content }: { children: React.ReactNode; choiceLayout?: (content: React.ReactNode) => React.ReactNode }) {
  const { t } = useTranslation();
  const state = useConsoleTargetState();
  // The scope the SHELL is in — without the workspace this page itself names
  // for it, which would otherwise read back as "one target" right here.
  const scope = React.useMemo(() => readScopeOf({ ...state, impliedTarget: null }), [state]);
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const named = searchParams.get("workspaceRef");
  // The workspace this page last named to the store. The page itself mounts
  // only once that is the one being viewed.
  const [addressed, setAddressed] = React.useState<ConsoleTarget | null>(null);

  let viewing: ConsoleTarget | null = null;
  if (scope.kind === "all") {
    // An explicit page choice belongs to this route's history entry. Always
    // resolve it from the current catalog; a removed name cannot select a
    // different workspace, even if only one remains readable.
    if (named !== null) viewing = scope.targets.find((target) => target.workspaceRef === named) ?? null;
    else if (scope.targets.length === 1) viewing = scope.targets[0] ?? null;
  }

  // Names the viewed workspace to the store — and names it again whenever
  // anything else cleared it (a host tab, a re-choice): the page is still
  // shown, so its requests must still reach that workspace. The dependency on
  // the store's own note is what makes this self-correcting.
  const notedRef = state.impliedTarget?.workspaceRef ?? null;
  const notedRevision = state.impliedTarget?.bindingRevision ?? null;
  React.useEffect(() => {
    setImpliedTarget(scope.kind === "all" ? viewing : null);
    setAddressed(viewing);
  }, [scope.kind, viewing?.workspaceRef, viewing?.bindingRevision, notedRef, notedRevision]);
  React.useEffect(() => () => setImpliedTarget(null), []);

  const cleanRoute = routeForScopeChange(location.pathname, location.search);
  const chooseSource = (ref: string | null): void => {
    const url = new URL(cleanRoute, "http://console.invalid");
    const query = withPageSource(url.search, ref);
    void navigate(url.pathname + (query ? "?" + query : ""), { state: null });
  };
  // A forged, obsolete or ambiguous deep link must not read that ID from a
  // different explicit workspace (including two copies of workspaceRef).
  if (searchParams.getAll("workspaceRef").length > 1
    || (scope.kind === "target" && named !== null && named !== scope.target.workspaceRef)) {
    return <>{choiceLayout(<div role="status" className="space-y-2 text-body text-ink-3"><p>{t("components.scope.recordSourceMismatch")}</p><Link className="text-gov underline" to={cleanRoute}>{t("pages.principles.detail.backToList")}</Link></div>)}</>;
  }
  if (scope.kind !== "all") return <React.Fragment key={scope.kind === "target" ? scope.target.workspaceRef + ":" + scope.target.bindingRevision : "single"}>{children}</React.Fragment>;
  if (viewing === null) {
    if (scope.targets.length === 0) {
      return <>{choiceLayout(
        <p className="rounded-[var(--radius-sm)] border border-line bg-paper-2/60 px-3 py-2 text-body text-ink-3" role="status" data-testid="requires-target-none">
          {t("components.scope.noWorkspaceToView")}
        </p>
      )}</>;
    }
    return <>{choiceLayout(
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
                onClick={() => chooseSource(target.workspaceRef)}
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
    )}</>;
  }
  // One commit behind: the store names the workspace in this component's own
  // effect, and the page's first request must already find it there.
  if (!same(addressed, viewing) || !same(state.impliedTarget, viewing)) return null;
  return (
    <>
      {/* Said out loud, always: this page is one workspace's — whatever it
          shows or changes is that workspace's, and a workspace several hosts
          share is every one of theirs (§3.1.7). */}
      {scope.targets.length > 1 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-[12px] text-ink-3" data-testid="requires-target-viewing" data-workspace={viewing.workspaceRef}>
          <span>{t("components.scope.viewingWorkspace", { name: viewing.name })}</span>
          {viewing.hostKinds.map((host) => (
            <Badge key={host} variant="secondary">{t(`components.consoleTarget.hosts.${host}`, { defaultValue: host })}</Badge>
          ))}
          <button
            type="button"
            onClick={() => chooseSource(null)}
            data-testid="requires-target-another"
            className="text-gov underline underline-offset-2 hover:text-gov-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40"
          >
            {t("components.scope.chooseAnother")}
          </button>
        </div>
      )}
      <React.Fragment key={viewing.workspaceRef + ":" + viewing.bindingRevision}>{children}</React.Fragment>
    </>
  );
}
