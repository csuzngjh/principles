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
/** The header that asks for the all-hosts READ scope (§3.1.7); its only value is `all`. */
export const SCOPE_HEADER = "x-pd-scope";
export const SCOPE_ALL = "all";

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
  /** Which exact GET reads accept the all-hosts scope and answer merged — the server's own registry, published. */
  readonly allScopeReads: readonly string[];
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
  const allScopeReads = stringList(value.allScopeReads);
  if (allScopeReads === undefined || !allScopeReads.every((read) => read.startsWith("/api/") && !read.includes("?"))) return null;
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
    allScopeReads,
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

/** The host filter a link names (`/?host=codex`, the all-hosts scope narrowed to one host); anything else is no filter. */
export function readRequestedHostKind(search: string): string | null {
  const requested = new URLSearchParams(search).get("host");
  return requested !== null && /^[a-z][a-z0-9_-]{0,31}$/.test(requested) ? requested : null;
}

/** The address that opens one target: the query comes before the hash route, so HashRouter never sees it. */
export function targetAddress(pathname: string, hash: string, workspaceRef: string): string {
  const url = new URL(`http://console.invalid${pathname}`);
  url.searchParams.delete("host");
  url.searchParams.set("workspaceRef", workspaceRef);
  return `${url.pathname}${url.search}${hash}`;
}

/** The address of the all-hosts scope, optionally narrowed to one host; a stale target link is not kept. */
export function scopeAddress(pathname: string, hash: string, hostKind: string | null): string {
  const url = new URL(`http://console.invalid${pathname}`);
  url.searchParams.delete("workspaceRef");
  url.searchParams.delete("host");
  if (hostKind !== null) url.searchParams.set("host", hostKind);
  return `${url.pathname}${url.search}${hash}`;
}


/** A detail is local to its source. On an explicit scope change keep the user's
 * location and ordinary list filters, never carry a record ID, decision or deep-link
 * state into another workspace. Opening a bookmark/history entry is NOT a switch. */
export function routeForScopeChange(pathname: string, search: string): string {
  let list = pathname;
  if (/^\/principles\/(?!core\/?$)[^/]+\/?$/.test(list)) list = "/principles";
  else if (list.startsWith("/examiner/studies/")) list = "/examiner";
  else if (list.startsWith("/review/")) list = "/focus";
  const params = new URLSearchParams(search);
  for (const key of [...params.keys()]) {
    if (!["tab", "status", "mode", "q", "sort", "disposition"].includes(key)) params.delete(key);
  }
  const filters = params.toString();
  return list + (filters ? "?" + filters : "");
}

/** Replace (not append) a page-local source, or drop it when leaving a detail. */
export function withPageSource(search: string | URLSearchParams, ref: string | null): string {
  const params = new URLSearchParams(search);
  params.delete("workspaceRef");
  if (ref !== null) params.set("workspaceRef", ref);
  return params.toString();
}

/** Whether a request path is one the server dispatches by target. The query never decides; the mount does. */
export function isTargetDispatchable(path: string, dispatchablePrefixes: readonly string[]): boolean {
  const route = path.split("?")[0] ?? path;
  return dispatchablePrefixes.some((prefix) => route === prefix || route.startsWith(`${prefix}/`));
}

/** Whether a GET on this path is a merged read: the server's exact-path registry, never a prefix. */
export function isAllScopeRead(path: string, allScopeReads: readonly string[]): boolean {
  const route = path.split("?")[0] ?? path;
  return allScopeReads.includes(route);
}

/** The headers that address one target. A write needs the revision; a read may carry it too — one pair for both. */
export function targetRequestHeaders(target: TargetAddress): Record<string, string> {
  return { [WORKSPACE_REF_HEADER]: target.workspaceRef, [BINDING_REVISION_HEADER]: target.bindingRevision };
}

/** What addresses one workspace wherever the UI names it: a catalog target, or the source stamped on a merged row. */
export interface TargetAddress {
  readonly workspaceRef: string;
  readonly bindingRevision: string;
}

/** The stamp every merged record carries (§4.2 "资源引用"): the workspace it belongs to. `hostKind` on a record marks a host, never the workspace. */
export interface ItemSource extends TargetAddress {
  readonly workspaceName: string;
  readonly workspaceHostKinds: readonly string[];
}

/** Reads a row's workspace off a merged record; `null` when the record carries no complete, well-formed stamp. */
export function readItemSource(record: Record<string, unknown>): ItemSource | null {
  const ref = record.workspaceRef;
  const revision = record.bindingRevision;
  const name = record.workspaceName;
  const hosts = record.workspaceHostKinds;
  if (typeof ref !== "string" || !TARGET_REF_PATTERN.test(ref)) return null;
  if (typeof revision !== "string" || revision.length === 0) return null;
  if (typeof name !== "string" || name.length === 0) return null;
  if (!Array.isArray(hosts) || !hosts.every((host) => typeof host === "string" && host.length > 0)) return null;
  return { workspaceRef: ref, bindingRevision: revision, workspaceName: name, workspaceHostKinds: hosts };
}

const SOURCE_STATUSES: readonly SourceStatus[] = ["ok", "unavailable", "timeout", "error", "invalid"];

export type SourceStatus = "ok" | "unavailable" | "timeout" | "error" | "invalid";

/** One workspace as a merged read reports it (§4.2 "每来源状态与时间"; §3.2 "未知不能填 0"): the row stamp plus what the read made of it. */
export interface MergedSource<T> extends ItemSource {
  readonly status: SourceStatus;
  readonly at: string;
  readonly durationMs: number;
  /** Why it did not contribute — null for a source that did. */
  readonly reason: string | null;
  readonly message: string | null;
  readonly nextAction: string | null;
  /** The workspace's own whole answer; null unless the source contributed. */
  readonly data: T | null;
}

/** What a merged list read answers (§4.2 "列表响应"): the merged lists and counts, every source's status, and each workspace's own whole answer. */
export interface MergedRead<T> {
  readonly asOf: string;
  readonly hostKind: string | null;
  readonly catalogStatus: ConsoleCatalogStatus;
  readonly bindingRevision: string | null;
  readonly partial: boolean;
  readonly read: { readonly ok: number; readonly total: number };
  readonly sources: readonly MergedSource<T>[];
  readonly merged: Record<string, unknown>;
  readonly nextCursor: string | null;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Narrows what an all-hosts read answered (rc-1 … rc-4): every source's
 * status, its whole answer through the workspace's own validator, the merged
 * part, and the arithmetic between them. Anything that is not what this UI
 * understands yields `null` — a half-understood merge is never rendered.
 *
 * `validateMerged` checks the merged lists and counts; it receives the raw
 * `merged` object and returns it typed, or null.
 */
export function parseMergedRead<T, M>(
  value: unknown,
  validateSource: (data: unknown) => T | null,
  validateMerged: (merged: unknown) => M | null,
): (MergedRead<T> & { readonly mergedLists: M }) | null {
  if (!isRecord(value)) return null;
  if (value.scope !== "all") return null;
  if (typeof value.asOf !== "string" || value.asOf.length === 0) return null;
  if (value.hostKind !== null && typeof value.hostKind !== "string") return null;
  if (!CATALOG_STATUSES.includes(value.catalogStatus as ConsoleCatalogStatus)) return null;
  const bindingRevision = nullableString(value.bindingRevision);
  if (bindingRevision === undefined) return null;
  if (typeof value.partial !== "boolean") return null;
  if (!isRecord(value.read) || !nonNegativeInteger(value.read.ok) || !nonNegativeInteger(value.read.total)) return null;
  if (!Array.isArray(value.sources)) return null;
  const sources: MergedSource<T>[] = [];
  for (const item of value.sources) {
    if (!isRecord(item)) return null;
    // A source entry carries the same stamp a merged row does.
    const stamp = readItemSource({
      workspaceRef: item.workspaceRef,
      bindingRevision: item.bindingRevision,
      workspaceName: item.workspaceName,
      workspaceHostKinds: item.workspaceHostKinds,
    });
    if (stamp === null) return null;
    if (!SOURCE_STATUSES.includes(item.status as SourceStatus)) return null;
    if (typeof item.at !== "string" || item.at.length === 0) return null;
    if (!nonNegativeInteger(item.durationMs)) return null;
    const reason = nullableString(item.reason);
    const message = nullableString(item.message);
    const nextAction = nullableString(item.nextAction);
    if (reason === undefined || message === undefined || nextAction === undefined) return null;
    const reported = { status: item.status as SourceStatus, at: item.at, durationMs: item.durationMs, reason, message, nextAction };
    if (item.status === "ok") {
      // A source that contributed carries its answer and no reason.
      if (reason !== null) return null;
      const data = validateSource(item.data);
      if (data === null) return null;
      sources.push({ ...stamp, ...reported, data });
    } else {
      if (reason === null || Object.hasOwn(item, "data")) return null;
      sources.push({ ...stamp, ...reported, data: null });
    }
  }
  // The arithmetic must agree with the list it summarizes (身份一致性).
  const okCount = sources.filter((source) => source.status === "ok").length;
  if (value.read.ok !== okCount || value.read.total !== sources.length) return null;
  if (value.partial !== (okCount < sources.length)) return null;
  if (okCount === 0) return null;
  const mergedLists = validateMerged(value.merged);
  if (mergedLists === null) return null;
  const nextCursor = nullableString(value.nextCursor);
  if (nextCursor === undefined) return null;
  return {
    asOf: value.asOf,
    hostKind: value.hostKind,
    catalogStatus: value.catalogStatus as ConsoleCatalogStatus,
    bindingRevision,
    partial: value.partial,
    read: { ok: value.read.ok, total: value.read.total },
    sources,
    merged: isRecord(value.merged) ? value.merged : {},
    nextCursor,
    mergedLists,
  };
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
  | "no-readable-target"
  | "deep-link-unknown"
  | "deep-link-unreadable"
  /** Asked for from inside the app ("switch workspace"), not decided by a catalog. */
  | "switch";

export type StartupDecision =
  | { readonly kind: "enter"; readonly target: ConsoleTarget; readonly because: "deep-link" }
  /** The all-hosts read scope: every readable target answers, merged (§3.1.1 "顶部默认「全部宿主」"). */
  | { readonly kind: "all" }
  | {
      readonly kind: "choose";
      readonly reason: ChooseReason;
      /** The target a deep link named but which cannot be entered — shown with its own reason. */
      readonly requested: ConsoleTarget | null;
    };

/** The targets a read scope covers: every readable target, or those bound to one host. Unreadable ones are never read. */
export function scopeTargets(catalog: ConsoleCatalog | null, hostKind: string | null): ConsoleTarget[] {
  if (catalog === null) return [];
  return catalog.targets.filter((target) => target.readable && (hostKind === null || target.hostKinds.includes(hostKind)));
}

/**
 * What the single entry does with a catalog and an optional deep link
 * (§3.1.1, §4.0.2, §4.1 "失效深链提示重新选取"):
 *
 * - a deep link to a readable target enters it — the one-target view is
 *   always one explicit link away;
 * - a deep link to anything else never falls back to another workspace — the
 *   Owner chooses again, told why;
 * - without a deep link the entry is the all-hosts scope whenever anything
 *   can be read: one workspace or three, the Owner is not asked to pick what
 *   there was no need to pick;
 * - with nothing readable at all, the Owner is told and chooses again.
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
  if (scopeTargets(catalog, null).length > 0) return { kind: "all" };
  return { kind: "choose", reason: "no-readable-target", requested: null };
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
