import { useLocation, useNavigate } from "react-router-dom";
import { routeForScopeChange, scopeAddress, targetAddress, type ConsoleTarget } from "./console-target.js";
import { selectConsoleTarget, selectHostKind } from "./console-target-store.js";

/** HashRouter owns the page and its history key/index. Put the shell scope on
 * THAT new entry, not on the old one (which Back must return to unchanged). */
export function useScopeNavigation() {
  const location = useLocation();
  const navigate = useNavigate();
  return (choice: ConsoleTarget | string | null): void => {
    const route = routeForScopeChange(location.pathname, location.search);
    const address = globalThis.window.location.pathname + globalThis.window.location.search;
    const next = typeof choice === "object" && choice !== null
      ? targetAddress(address, "#" + route, choice.workspaceRef)
      : scopeAddress(address, "#" + route, choice);
    if (next !== address + globalThis.window.location.hash) {
      void navigate(route, { state: null });
      globalThis.window.history.replaceState(globalThis.window.history.state, "", next);
    }
    if (typeof choice === "object" && choice !== null) selectConsoleTarget(choice);
    else selectHostKind(choice);
  };
}
