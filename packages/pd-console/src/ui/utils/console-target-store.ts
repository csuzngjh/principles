/**
 * Which workspaces the UI is reading right now
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.1 / §3.1.7 / §4.2).
 *
 * One module-level state, read by the transport (`api-client.ts` addresses
 * every dispatchable request from it) and by the shell (the gate decides the
 * landing scope; the sidebar shows and switches it). It is browser memory
 * only — a derived view of the server's catalog, never a second record of it:
 * the address bar (`?workspaceRef=` for one target, `?host=` for the
 * all-hosts scope narrowed to a host) is what survives a reload.
 *
 * Three scopes, and what a request carries in each:
 *
 * - `single`: a single-workspace instance addresses nothing, as it always did;
 * - `target`: the one-target view (a deep link or an explicit pick) addresses
 *   every dispatchable request with that target and its verified revision;
 * - `all`: the all-hosts READ scope. A merged list read (the server's own
 *   registry, published on the catalog) asks for the scope; anything else
 *   must name one target itself — a row's own action does (it is stamped with
 *   its workspace), a page that views one workspace does through
 *   `impliedTarget`; otherwise the request is refused HERE, before it is
 *   sent, because the server would refuse it too: one workspace's answer is
 *   never shown under an "all hosts" title.
 */
import { useSyncExternalStore } from "react";
import {
  isAllScopeRead,
  isTargetDispatchable,
  retainSelectedTarget,
  scopeTargets,
  targetRequestHeaders,
  type ConsoleCatalog,
  type ConsoleScopeMode,
  type ConsoleTarget,
  type TargetAddress,
} from "./console-target.js";

export interface ConsoleTargetState {
  /** `unknown` until `/api/health` answered; a single-workspace instance addresses nothing. */
  readonly scopeMode: ConsoleScopeMode | "unknown";
  readonly catalog: ConsoleCatalog | null;
  /** The one-target view: a deep link or an explicit pick. Null in the all-hosts scope. */
  readonly target: ConsoleTarget | null;
  /** The Owner asked to choose again from inside the app; the gate shows the choice until a scope is picked. */
  readonly choiceRequested: boolean;
  /** The host tab of the all-hosts scope; null reads every host. */
  readonly hostKind: string | null;
  /**
   * The one workspace a page views while the shell reads all hosts (see
   * `RequiresTarget`). It addresses that page's requests and nothing else's.
   */
  readonly impliedTarget: ConsoleTarget | null;
}

const INITIAL_STATE: ConsoleTargetState = {
  scopeMode: "unknown", catalog: null, target: null, choiceRequested: false, hostKind: null, impliedTarget: null,
};

let state: ConsoleTargetState = INITIAL_STATE;
const listeners = new Set<() => void>();
const problemHandlers = new Set<(code: string) => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function update(next: Partial<ConsoleTargetState>): void {
  state = { ...state, ...next };
  emit();
}

export function getConsoleTargetState(): ConsoleTargetState {
  return state;
}

export function subscribeConsoleTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The scope state as React sees it. */
export function useConsoleTargetState(): ConsoleTargetState {
  return useSyncExternalStore(subscribeConsoleTarget, getConsoleTargetState, getConsoleTargetState);
}

export function setConsoleScopeMode(scopeMode: ConsoleScopeMode | "unknown"): void {
  update({ scopeMode });
}

/**
 * Takes a catalog sample. The dispatchable mounts follow the sample, and so
 * does the selected target's revision — so a write prepared now carries what
 * the server last verified. A target the sample no longer lists as readable
 * is deselected, and the gate asks again.
 */
export function applyConsoleCatalog(catalog: ConsoleCatalog): void {
  update({
    catalog,
    target: retainSelectedTarget(state.target, catalog),
    impliedTarget: retainSelectedTarget(state.impliedTarget, catalog),
  });
}

export function selectConsoleTarget(target: ConsoleTarget): void {
  update({ target, choiceRequested: false, impliedTarget: null });
}

export function clearConsoleTarget(): void {
  update({ target: null });
}

/** The all-hosts scope, narrowed to one host or reading every host (§3.1.1). */
export function selectHostKind(hostKind: string | null): void {
  update({ target: null, hostKind, choiceRequested: false, impliedTarget: null });
}

/**
 * "Switch workspace" from inside the app: nothing is addressed from here on,
 * and the gate shows the choice — whatever the address bar still names.
 */
export function requestTargetChoice(): void {
  update({ target: null, impliedTarget: null, choiceRequested: true });
}

/**
 * A page that views ONE workspace names it here for as long as it is shown.
 * Its own unaddressed requests are addressed to that workspace — before
 * anything else decides — so a page that says which workspace it views is
 * never answered by another, whatever scope the shell is in.
 */
export function setImpliedTarget(target: ConsoleTarget | null): void {
  const current = state.impliedTarget;
  if (current?.workspaceRef === target?.workspaceRef && current?.bindingRevision === target?.bindingRevision) return;
  update({ impliedTarget: target });
}

/**
 * Runs `run` as one workspace: every unaddressed request made inside it is
 * addressed to `address` — a row's own source, or the target it came from —
 * and only for as long as it runs. For a flow that reads one record's own
 * evidence through helpers that cannot name a workspace themselves. It is
 * not announced to the shell and does not move a hook's scope; it must not
 * run concurrently with another such flow for another workspace.
 */
let actingAddress: TargetAddress | null = null;
export async function actingAs<T>(address: TargetAddress | null, run: () => Promise<T>): Promise<T> {
  if (address === null) return run();
  const previous = actingAddress;
  actingAddress = address;
  try {
    return await run();
  } finally {
    if (actingAddress === address) actingAddress = previous;
  }
}

/** Back to "nothing known" — before a new probe, and between tests. */
export function resetConsoleTargetState(): void {
  state = INITIAL_STATE;
  emit();
}

export type ReadScope =
  | { readonly kind: "single" }
  | { readonly kind: "all"; readonly hostKind: string | null; readonly targets: readonly ConsoleTarget[] }
  | { readonly kind: "target"; readonly target: ConsoleTarget };

/** What the UI reads across, from the state: one bound workspace, every readable target, or the one picked or viewed. */
export function readScopeOf(current: ConsoleTargetState): ReadScope {
  if (current.scopeMode !== "aggregate") return { kind: "single" };
  if (current.choiceRequested) return { kind: "all", hostKind: current.hostKind, targets: scopeTargets(current.catalog, current.hostKind) };
  // A page that views one workspace reads that workspace, whatever scope the shell is in.
  const one = current.target ?? current.impliedTarget;
  if (one !== null) return { kind: "target", target: one };
  return { kind: "all", hostKind: current.hostKind, targets: scopeTargets(current.catalog, current.hostKind) };
}

export function useReadScope(): ReadScope {
  const current = useConsoleTargetState();
  return readScopeOf(current);
}

/** The host kinds bound in a catalog — which host tabs exist — in their fixed order. */
export function boundHostKinds(catalog: ConsoleCatalog | null): string[] {
  const known = ["openclaw", "codex", "workbuddy"];
  const bound = new Set((catalog?.targets ?? []).flatMap((target) => [...target.hostKinds]));
  return [...known.filter((host) => bound.has(host)), ...[...bound].filter((host) => !known.includes(host)).sort()];
}

/** Whether a request for this path is one the server dispatches by target. Only such a request can be refused for its target. */
export function isTargetAddressable(path: string): boolean {
  const { scopeMode, catalog } = state;
  return scopeMode === "aggregate" && catalog !== null && isTargetDispatchable(path, catalog.dispatchablePrefixes);
}

export interface RequestAddress {
  readonly path: string;
  readonly headers: Record<string, string>;
}

/** Why nothing can address a request: no workspace is named, and the scope does not cover it. */
export interface Unaddressable {
  readonly refused: { readonly code: "target_required"; readonly message: string; readonly nextAction: string };
}

function withHost(path: string, hostKind: string): string {
  const url = new URL(`http://console.invalid${path}`);
  if (!url.searchParams.has("host")) url.searchParams.set("host", hostKind);
  return `${url.pathname}${url.search}`;
}

function mergedAddress(path: string, method: string): RequestAddress | Unaddressable {
  // While the choice is shown the scope itself is undetermined: only a request
  // that names its workspace goes out.
  if (state.choiceRequested) {
    return {
      refused: {
        code: "target_required",
        message: "No workspace is chosen yet; the request waits for the choice.",
        nextAction: "Choose a workspace, or read all hosts.",
      },
    };
  }
  if (state.catalog !== null && isAllScopeRead(path, state.catalog.allScopeReads) && (method === "GET" || method === "HEAD")) {
    return { path: state.hostKind === null ? path : withHost(path, state.hostKind), headers: { "x-pd-scope": "all" } };
  }
  return {
    refused: {
      code: "target_required",
      message: "This request answers for one workspace at a time; the all-hosts scope does not cover it.",
      nextAction: "Name the workspace on the request (a row's own source, or the page's target), or read all hosts.",
    },
  };
}

/**
 * How the current scope addresses a request: the path to send and the headers
 * to send it with — or why it cannot. Evaluated when the request starts, so
 * a later scope change never moves a request already in flight.
 */
export function currentRequestAddress(path: string, method: string, across = false): RequestAddress | Unaddressable {
  const unaddressed: RequestAddress = { path, headers: {} };
  if (state.scopeMode !== "aggregate") return unaddressed;
  if (!isTargetAddressable(path)) return unaddressed;
  // A flow that runs as one workspace, whatever the scope — even while a
  // choice is shown, because the record it acts on names its workspace.
  if (actingAddress !== null) return { path, headers: targetRequestHeaders(actingAddress) };
  // A read across the scope is nobody's page: which workspace a page views
  // does not apply to it.
  if (across) return mergedAddress(path, method);
  const choosing = state.choiceRequested;
  // A page that says which workspace it views is answered by that workspace —
  // even on a route that would otherwise be a merged read, because the page is
  // not reading across, it is reading one.
  if (!choosing && state.impliedTarget !== null) {
    return { path, headers: targetRequestHeaders(state.impliedTarget) };
  }
  if (!choosing && state.target !== null) {
    return { path, headers: targetRequestHeaders(state.target) };
  }
  return mergedAddress(path, method);
}

/** The headers that address the selected target for this request, or none. Kept for callers that only need the headers of a selected target. */
export function currentTargetHeaders(path: string): Record<string, string> {
  const address = currentRequestAddress(path, "GET");
  return "headers" in address ? address.headers : {};
}

/**
 * A request came back refused because of its target (stale, unknown,
 * required…). The transport reports the code; the shell listens and
 * re-samples the catalog — see the gate.
 */
export function notifyTargetProblem(code: string): void {
  for (const handler of problemHandlers) handler(code);
}

/**
 * The Owner asked for a fresh sample of the bindings by hand (a catalog that
 * could not be re-verified). Reaches the same single-flight re-sample the
 * gate runs for a target problem — one owner for "sample now".
 */
export function requestCatalogResample(): void {
  for (const handler of problemHandlers) handler('catalog_refresh_requested');
}

export function onTargetProblem(handler: (code: string) => void): () => void {
  problemHandlers.add(handler);
  return () => {
    problemHandlers.delete(handler);
  };
}
