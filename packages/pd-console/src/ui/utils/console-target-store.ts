/**
 * Which Console target the UI is addressing right now
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.2).
 *
 * One module-level state, read by the transport (`api-client.ts` attaches the
 * target to every dispatchable request) and by the shell (the gate decides
 * whether a target is selected; the sidebar shows which). It is browser
 * memory only — a derived view of the server's catalog, never a second
 * record of it: the address bar (`?workspaceRef=`) is what survives a reload.
 */
import { useSyncExternalStore } from "react";
import {
  isTargetDispatchable,
  retainSelectedTarget,
  targetRequestHeaders,
  type ConsoleCatalog,
  type ConsoleScopeMode,
  type ConsoleTarget,
} from "./console-target.js";

export interface ConsoleTargetState {
  /** `unknown` until `/api/health` answered; a single-workspace instance addresses nothing. */
  readonly scopeMode: ConsoleScopeMode | "unknown";
  readonly catalog: ConsoleCatalog | null;
  readonly target: ConsoleTarget | null;
  /** The Owner asked to choose again from inside the app; the gate shows the choice until a target is picked. */
  readonly choiceRequested: boolean;
}

const INITIAL_STATE: ConsoleTargetState = { scopeMode: "unknown", catalog: null, target: null, choiceRequested: false };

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

/** The selected-target state as React sees it. */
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
  update({ catalog, target: retainSelectedTarget(state.target, catalog) });
}

export function selectConsoleTarget(target: ConsoleTarget): void {
  update({ target, choiceRequested: false });
}

export function clearConsoleTarget(): void {
  update({ target: null });
}

/**
 * "Switch workspace" from inside the app: nothing is addressed from here on,
 * and the gate shows the choice — whatever the address bar still names.
 */
export function requestTargetChoice(): void {
  update({ target: null, choiceRequested: true });
}

/** Back to "nothing known" — before a new probe, and between tests. */
export function resetConsoleTargetState(): void {
  state = INITIAL_STATE;
  emit();
}

/**
 * Whether a request for this path is one the server dispatches by target.
 * Only such a request can be refused for its target, so only such a refusal
 * is the shell's business (never the catalog's own reads, which would
 * otherwise re-trigger themselves).
 */
export function isTargetAddressable(path: string): boolean {
  const { scopeMode, catalog } = state;
  return scopeMode === "aggregate" && catalog !== null && isTargetDispatchable(path, catalog.dispatchablePrefixes);
}

/**
 * The headers that address the selected target for this request, or none:
 * a single-workspace instance, an undispatchable (installation-level) mount,
 * or no target selected yet.
 */
export function currentTargetHeaders(path: string): Record<string, string> {
  const { target } = state;
  return isTargetAddressable(path) && target !== null ? targetRequestHeaders(target) : {};
}

/**
 * A request came back refused because of its target (stale, unknown,
 * required…). The transport reports the code; the shell listens and
 * re-samples the catalog — see the gate.
 */
export function notifyTargetProblem(code: string): void {
  for (const handler of problemHandlers) handler(code);
}

export function onTargetProblem(handler: (code: string) => void): () => void {
  problemHandlers.add(handler);
  return () => {
    problemHandlers.delete(handler);
  };
}
