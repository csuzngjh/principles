/**
 * The Console's target model on the browser side
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 / §4.0 / §4.1 / §4.2).
 *
 * An aggregate Console instance serves several workspaces of one installation
 * and answers a business request only for the target the request names. The UI
 * therefore holds one selected target and addresses every dispatchable request
 * to it; a single-workspace instance keeps the behavior it always had and no
 * request is addressed at all.
 *
 * Pure functions and validators only — no transport, no React. The module-
 * level state lives in `console-target-store.ts`; the transport reads it.
 */

/** Wire names of the two request headers the server dispatches on (§4.2). */
export const WORKSPACE_REF_HEADER = "x-pd-workspace-ref";
export const BINDING_REVISION_HEADER = "x-pd-binding-revision";

/** The one protocol version this UI speaks; a catalog of another version is not understood, not guessed at. */
export const SUPPORTED_AGGREGATION_PROTOCOL_VERSION = 1;

/**
 * The shape of a workspace reference — a mirror of `WORKSPACE_REF_PATTERN`
 * in `@principles/install-layout`, which derives the references; the browser
 * bundle cannot import that module. A test pins the two to the same pattern.
 */
export const TARGET_REF_PATTERN = /^ws_[0-9a-f]{24}$/;

export type ConsoleScopeMode = "single" | "aggregate";

export type ConsoleCatalogStatus = "pending" | "ready" | "stale" | "unavailable";

/** One workspace the instance can serve. No path: targets are addressed by opaque ref. */
export interface ConsoleTarget {
  readonly workspaceRef: string;
  readonly bindingRevision: string;
  readonly hostKinds: readonly string[];
  readonly name: string;
  readonly discoveryVerdict: string;
  readonly readable: boolean;
  readonly writable: boolean;
  readonly conflict: boolean;
  readonly reason: string | null;
  readonly nextAction: string | null;
}

export interface ConsoleCatalog {
  readonly status: ConsoleCatalogStatus;
  readonly sampledAt: string | null;
  readonly degradedReason: string | null;
  readonly nextAction: string | null;
  /** Which `/api/...` mounts take a target — published by the server so both sides share one list. */
  readonly dispatchablePrefixes: readonly string[];
  readonly targets: readonly ConsoleTarget[];
}

const CATALOG_STATUSES: readonly ConsoleCatalogStatus[] = ["pending", "ready", "stale", "unavailable"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : undefined;
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) return undefined;
  return value;
}

function parseTarget(value: unknown): ConsoleTarget | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.workspaceRef !== "string" || !TARGET_REF_PATTERN.test(value.workspaceRef)) return undefined;
  if (typeof value.bindingRevision !== "string" || value.bindingRevision.length === 0) return undefined;
  if (typeof value.name !== "string" || value.name.length === 0) return undefined;
  if (typeof value.discoveryVerdict !== "string") return undefined;
  if (typeof value.readable !== "boolean" || typeof value.writable !== "boolean" || typeof value.conflict !== "boolean") {
    return undefined;
  }
  const hostKinds = stringList(value.hostKinds);
  if (hostKinds === undefined) return undefined;
  const reason = nullableString(value.reason);
  const nextAction = nullableString(value.nextAction);
  if (reason === undefined || nextAction === undefined) return undefined;
  return {
    workspaceRef: value.workspaceRef,
    bindingRevision: value.bindingRevision,
    hostKinds,
    name: value.name,
    discoveryVerdict: value.discoveryVerdict,
    readable: value.readable,
    writable: value.writable,
    conflict: value.conflict,
    reason,
    nextAction,
  };
}

/**
 * Narrows what `/api/console/targets` answered (rc-1 … rc-4): every field is
 * checked, every array element too. Anything that is not what this UI
 * understands yields `null` — a shape that is not understood is reported as
 * such, never partly rendered.
 */
export function parseConsoleCatalog(value: unknown): ConsoleCatalog | null {
  if (!isRecord(value)) return null;
  if (value.aggregationProtocolVersion !== SUPPORTED_AGGREGATION_PROTOCOL_VERSION) return null;
  if (typeof value.status !== "string" || !CATALOG_STATUSES.includes(value.status as ConsoleCatalogStatus)) return null;
  const dispatchablePrefixes = stringList(value.dispatchablePrefixes);
  if (dispatchablePrefixes === undefined || !dispatchablePrefixes.every((prefix) => prefix.startsWith("/api/"))) return null;
  if (!Array.isArray(value.targets)) return null;
  const targets: ConsoleTarget[] = [];
  for (const item of value.targets) {
    const target = parseTarget(item);
    if (target === undefined) return null;
    targets.push(target);
  }
  const sampledAt = nullableString(value.sampledAt);
  const degradedReason = nullableString(value.degradedReason);
  const nextAction = nullableString(value.nextAction);
  if (sampledAt === undefined || degradedReason === undefined || nextAction === undefined) return null;
  return {
    status: value.status as ConsoleCatalogStatus,
    sampledAt,
    degradedReason,
    nextAction,
    dispatchablePrefixes,
    targets,
  };
}

/** The scope a `/api/health` answer declares; `null` when it declares none (an older server, or not a console). */
export function parseInstanceScope(value: unknown): ConsoleScopeMode | null {
  if (!isRecord(value) || !isRecord(value.instance)) return null;
  return value.instance.scopeMode === "aggregate" ? "aggregate" : value.instance.scopeMode === "single" ? "single" : null;
}

/** The workspace a deep link names (`/?workspaceRef=<ref>`); anything but a well-formed ref is no request. */
export function readRequestedTargetRef(search: string): string | null {
  const requested = new URLSearchParams(search).get("workspaceRef");
  return requested !== null && TARGET_REF_PATTERN.test(requested) ? requested : null;
}

/** The address that opens one target: the query comes before the hash route, so HashRouter never sees it. */
export function targetAddress(pathname: string, hash: string, workspaceRef: string): string {
  const url = new URL(`http://console.invalid${pathname}`);
  url.searchParams.set("workspaceRef", workspaceRef);
  return `${url.pathname}${url.search}${hash}`;
}

/** Whether a request path is one the server dispatches by target. The query never decides; the mount does. */
export function isTargetDispatchable(path: string, dispatchablePrefixes: readonly string[]): boolean {
  const route = path.split("?")[0] ?? path;
  return dispatchablePrefixes.some((prefix) => route === prefix || route.startsWith(`${prefix}/`));
}

/** The headers that address one target. A write needs the revision; a read may carry it too — one pair for both. */
export function targetRequestHeaders(target: ConsoleTarget): Record<string, string> {
  return { [WORKSPACE_REF_HEADER]: target.workspaceRef, [BINDING_REVISION_HEADER]: target.bindingRevision };
}

/**
 * Refusals that are about WHICH target a request named. On any of them the
 * shell re-samples the catalog (§4.1 "写之前强制复核"): the answer may have
 * changed which workspace is which, and the Owner is re-asked if so.
 */
export const TARGET_PROBLEM_CODES: ReadonlySet<string> = new Set([
  "target_required",
  "target_stale",
  "target_unknown",
  "target_binding_unverified",
  "targets_pending",
  "targets_unavailable",
]);

export type ChooseReason =
  | "several-readable-targets"
  | "no-readable-target"
  | "deep-link-unknown"
  | "deep-link-unreadable"
  /** Asked for from inside the app ("switch workspace"), not decided by a catalog. */
  | "switch";

export type StartupDecision =
  | { readonly kind: "enter"; readonly target: ConsoleTarget; readonly because: "deep-link" | "only-readable-target" }
  | {
      readonly kind: "choose";
      readonly reason: ChooseReason;
      /** The target a deep link named but which cannot be entered — shown with its own reason. */
      readonly requested: ConsoleTarget | null;
    };

/**
 * What the single entry does with a catalog and an optional deep link
 * (§4.0.2, §4.1 "失效深链提示重新选取"):
 *
 * - a deep link to a readable target enters it;
 * - a deep link to anything else never falls back to another workspace — the
 *   Owner chooses again, told why;
 * - with exactly one readable target there is nothing to choose — it is entered;
 * - otherwise the Owner picks.
 */
export function decideStartupTarget(catalog: ConsoleCatalog, requestedRef: string | null): StartupDecision {
  if (requestedRef !== null) {
    const requested = catalog.targets.find((target) => target.workspaceRef === requestedRef) ?? null;
    if (requested !== null && requested.readable) return { kind: "enter", target: requested, because: "deep-link" };
    return {
      kind: "choose",
      reason: requested === null ? "deep-link-unknown" : "deep-link-unreadable",
      requested,
    };
  }
  const readable = catalog.targets.filter((target) => target.readable);
  if (readable.length === 1 && readable[0] !== undefined) {
    return { kind: "enter", target: readable[0], because: "only-readable-target" };
  }
  return { kind: "choose", reason: readable.length === 0 ? "no-readable-target" : "several-readable-targets", requested: null };
}

/**
 * The target the Owner had, as a later catalog sample sees it: the same target
 * keeps being selected across samples (its revision follows the sample), and
 * a target that vanished or stopped being readable is no longer selected.
 */
export function retainSelectedTarget(selected: ConsoleTarget | null, catalog: ConsoleCatalog): ConsoleTarget | null {
  if (selected === null) return null;
  const current = catalog.targets.find((target) => target.workspaceRef === selected.workspaceRef);
  return current !== undefined && current.readable ? current : null;
}
