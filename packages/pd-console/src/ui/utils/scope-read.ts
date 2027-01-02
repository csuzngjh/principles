/**
 * Reading across the workspaces of the current scope
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 / §4.2 / §7).
 *
 * The one place that answers "which workspaces am I seeing" for every page:
 *
 * - `readScoped` — a merged list read. In the all-hosts scope it is the
 *   server's merged read: every workspace's own whole answer, the rows
 *   stamped with the workspace each belongs to, the summed counts, and every
 *   source's status. In the one-target view, or on a single-workspace
 *   instance, it is the same route answered by that one workspace, shaped the
 *   same way.
 * - `readTargets` — the SAME route asked of each workspace of the scope on
 *   its own, within one budget each: for what is one workspace's own (a
 *   config card, a health view). Nothing is merged here, because nothing of
 *   one workspace's stands for another's.
 *
 * `useScopeRead` and `useTargetReads` are the same reads as hooks. The hooks
 * drop what arrives late (§4.2 "切换筛选时取消或丢弃旧请求"): a read is tied to
 * the scope and the parameters it started with, and an answer that lands
 * after they moved is never shown under them.
 */
import * as React from "react";
import type { ApiResponse } from "../../types.js";
import { isPlainRecord, request, type RequestOptions } from "../api-client.js";
import {
  parseMergedRead,
  readItemSource,
  type ConsoleTarget,
  type ItemSource,
  type MergedSource,
} from "./console-target.js";
import { getConsoleTargetState, readScopeOf, useConsoleTargetState, type ConsoleTargetState, type ReadScope } from "./console-target-store.js";

/** A row and the workspace it belongs to — `null` only on a single-workspace instance. */
export interface StampedRow<TItem> {
  readonly row: TItem;
  readonly source: ItemSource | null;
}

/** The stamp of a catalog target: the same shape a merged row carries. */
export function stampOfTarget(target: ConsoleTarget): ItemSource {
  return { workspaceRef: target.workspaceRef, bindingRevision: target.bindingRevision, workspaceName: target.name, workspaceHostKinds: [...target.hostKinds] };
}

/**
 * The workspace the calling page VIEWS — the one it was picked for, or the one
 * it names itself. Its own records are identified by this stamp, so that the
 * same record id in another workspace is never taken for them. `null` on a
 * single-workspace instance and in the all-hosts scope.
 */
export function useWorkspaceStamp(): ItemSource | null {
  const state = useConsoleTargetState();
  const scope = readScopeOf(state);
  const target = scope.kind === "target" ? scope.target : null;
  // The same object for as long as it is the same workspace at the same
  // revision. `target` is identified by these three; the catalog replaces the
  // object itself on every sample.
  return React.useMemo(
    () => (target === null ? null : stampOfTarget(target)),
    [target?.workspaceRef, target?.bindingRevision, target?.name],
  );
}

/** One workspace's whole answer, and which workspace it is. */
export interface WorkspaceAnswer<T> {
  readonly source: ItemSource | null;
  readonly data: T;
}

export interface ReadFailure {
  readonly message: string;
  readonly code: string | undefined;
  readonly nextAction: string | undefined;
}

/** What a merged read could and could not see. */
export interface ScopedRead<T> {
  /** One entry per workspace that answered, in catalog order. */
  readonly answered: readonly WorkspaceAnswer<T>[];
  /** The workspaces that did not answer, each with its reason (all-hosts scope only). */
  readonly failed: readonly MergedSource<T>[];
  /** Set when the read itself failed: nothing answered, the scope cannot cover it, the network did. */
  readonly failure: ReadFailure | null;
  readonly partial: boolean;
  readonly read: { readonly ok: number; readonly total: number } | null;
  /** The summed counts of the merged read (a KNOWN lower bound while `partial` is true), by their field names. */
  readonly counts: Readonly<Record<string, unknown>>;
  /** Revision of the catalog this answer was served from (all-hosts scope only). */
  readonly bindingRevision: string | null;
  readonly asOf: string | null;
}

/** Which list of the route the merged rows are taken from, and how one record is validated. */
export interface ScopedList<TItem> {
  readonly field: string;
  readonly validateItem: (value: unknown) => TItem | null;
}

/** Identifies the workspaces a read covers; it changes whenever that set does. */
export function scopeKey(scope: ReadScope): string {
  if (scope.kind === "single") return "single";
  if (scope.kind === "target") return `target|${scope.target.workspaceRef}|${scope.target.bindingRevision}`;
  const sources = scope.targets.map(({ workspaceRef, bindingRevision }) => [workspaceRef, bindingRevision] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(["all", scope.hostKind, sources]);
}

/**
 * Validates the merged part of an all-hosts read for one list: every row
 * through the workspace's own item validator, and carrying a complete stamp.
 */
export function mergedRowsValidator<TItem>(
  field: string,
  validateItem: (value: unknown) => TItem | null,
): (merged: unknown) => StampedRow<TItem>[] | null {
  return (merged) => {
    if (!isPlainRecord(merged) || !Array.isArray(merged[field])) return null;
    const rows: StampedRow<TItem>[] = [];
    for (const raw of merged[field] as unknown[]) {
      if (!isPlainRecord(raw)) return null;
      const source = readItemSource(raw);
      const row = validateItem(raw);
      if (source === null || row === null) return null;
      rows.push({ row, source });
    }
    return rows;
  };
}

const failureOf = (response: { readonly error: string; readonly code?: string; readonly nextAction?: string }): ReadFailure => ({
  message: response.error, code: response.code, nextAction: response.nextAction,
});

const stampOf = (source: MergedSource<unknown>): ItemSource => ({
  workspaceRef: source.workspaceRef, bindingRevision: source.bindingRevision, workspaceName: source.workspaceName, workspaceHostKinds: source.workspaceHostKinds,
});

/** Nothing was read: the shape every failed read has. */
const emptyRead = (): ScopedRead<never> & { readonly rows: readonly StampedRow<never>[] } => ({
  answered: [], failed: [], failure: null, partial: false, read: null, counts: {}, bindingRevision: null, asOf: null, rows: [],
});

export type ScopedReadResult<T, TItem> = ScopedRead<T> & { readonly rows: readonly StampedRow<TItem>[] };

/** What a scope read needs besides the route: which list to stamp, and how one workspace answers. */
export interface ScopedReadOptions<T, TItem> {
  readonly list?: ScopedList<TItem>;
  readonly one?: () => Promise<ApiResponse<T>>;
  /**
   * The read is the SCOPE's, even while a page inside it views one workspace
   * (a catalog whose reader pane names a workspace): that page's workspace
   * does not narrow it.
   */
  readonly across?: boolean;
}

/** The scope of a shell state — without the workspace a page inside it views when the read is the scope's own. */
function scopeForState(current: ConsoleTargetState, across: boolean | undefined): ReadScope {
  return readScopeOf(across === true ? { ...current, impliedTarget: null } : current);
}

/** The scope a read covers, as the shell is when it starts. */
function readScopeForRead(across: boolean | undefined): ReadScope {
  return scopeForState(getConsoleTargetState(), across);
}

/**
 * Identifies the workspaces the shell currently covers, for a page that reads
 * through `readScoped`/`readTargets` when they change: a page's own effect
 * depends on this, not on the store's state object (which the catalog
 * replaces on every sample). `across` as on the reads.
 */
export function useReadScopeKey(across?: boolean): string {
  const targetState = useConsoleTargetState();
  return scopeKey(scopeForState(targetState, across));
}

/**
 * The scope the SHELL is in — the workspaces it covers — without the
 * workspace a page inside it views. A page that is one workspace's own full
 * view inside the all-hosts scope decides by this, so that the workspace it
 * itself is viewing never turns it back into the scope's overview.
 */
export function useShellScope(): ReadScope {
  const targetState = useConsoleTargetState();
  return scopeForState(targetState, true);
}

/**
 * A merged list read across the workspaces of the current scope, answered as
 * each workspace's own whole answer (`answered`) plus what the merge made of
 * it. With a `list`, the merged rows are validated record by record and
 * returned as `rows`; without one, only the per-workspace answers are.
 *
 * `one` is the route's own fetcher — how ONE workspace answers (a
 * single-workspace instance, the one-target view, a page that views one).
 * Given it, that scope reads through it, exactly as the page always did.
 */
export async function readScoped<T, TItem = never>(
  path: string,
  validate: (value: unknown) => T | null,
  { list, one, across }: ScopedReadOptions<T, TItem> = {},
): Promise<ScopedReadResult<T, TItem>> {
  const scope = readScopeForRead(across);
  // Addressed as the scope was when the read started: one workspace's own
  // answer, or the merged read of the scope — whatever page is shown.
  const address: RequestOptions = scope.kind === "all" ? { scope: "all" } : scope.kind === "target" ? { target: scope.target } : {};
  if (scope.kind !== "all") {
    // Through the route's own fetcher the answer is already validated by that
    // fetcher (and shaped by it); its rows are taken as they came. A plain
    // request validates each row here.
    const response = one !== undefined ? await one().catch((error: unknown) => ({ success: false as const, error: error instanceof Error ? error.message : "unknown_error" })) : await request<T>(path, address, validate);
    if (!response.success) return { ...emptyRead(), failure: failureOf(response) };
    const source = scope.kind === "target" ? stampOfTarget(scope.target) : null;
    // The one workspace's rows, stamped like merged ones — or not at all.
    const records = list === undefined ? [] : (response.data as Record<string, unknown>)[list.field];
    const rows: StampedRow<TItem>[] = !Array.isArray(records) ? [] : records.flatMap((raw): StampedRow<TItem>[] => {
      if (!isPlainRecord(raw)) return [];
      // The fetcher's own validator vouches for this row: only its type is narrowed here.
      const row = one !== undefined ? (raw as TItem) : (list as ScopedList<TItem>).validateItem(raw);
      return row === null ? [] : [{ row, source }];
    });
    return { ...emptyRead(), answered: [{ source, data: response.data }], asOf: new Date().toISOString(), rows };
  }
  const response = await request(path, address, (raw) => parseMergedRead(raw, validate, (part): { readonly rows: readonly StampedRow<unknown>[]; readonly counts: Record<string, unknown> } | null => {
    if (!isPlainRecord(part)) return null;
    const rows = list === undefined ? [] : mergedRowsValidator(list.field, list.validateItem)(part);
    return rows === null ? null : { rows, counts: part };
  }));
  if (!response.success) return { ...emptyRead(), failure: failureOf(response) };
  const { mergedLists, ...data } = response.data;
  const okSources = data.sources.filter((source) => source.status === "ok" && source.data !== null);
  return {
    answered: okSources.map((source) => ({ source: stampOf(source), data: source.data as T })),
    failed: data.sources.filter((source) => source.status !== "ok"),
    failure: null,
    partial: data.partial,
    read: data.read,
    counts: mergedLists.counts,
    bindingRevision: data.bindingRevision,
    asOf: data.asOf,
    rows: mergedLists.rows as StampedRow<TItem>[],
  };
}

// ── the same reads as hooks ──────────────────────────────────────────────────

export type ReadStatus = "loading" | "ready" | "error" | "unaddressed";

export interface ScopeReadState<T, TItem> extends ScopedRead<T> {
  readonly status: ReadStatus;
  readonly rows: readonly StampedRow<TItem>[];
  readonly reload: () => void;
}

export interface ScopeReadOptions<T, TItem> extends ScopedList<TItem> {
  readonly path: string;
  /** The route's own response validator — applied to each workspace's whole answer. */
  readonly validate: (value: unknown) => T | null;
  /** The route's own fetcher: how one workspace answers (`readScoped`). */
  readonly one?: () => Promise<ApiResponse<T>>;
  /** Re-read when any of these change (filters, paging). */
  readonly deps?: readonly unknown[];
  /** The read is the scope's, even while a page inside it views one workspace (`ScopedReadOptions.across`). */
  readonly across?: boolean;
}

/**
 * A list read across the workspaces of the current scope, as a hook. Nothing
 * is shown for a scope or a filter that was just left: only a result of the
 * current one.
 */
export function useScopeRead<T, TItem>(options: ScopeReadOptions<T, TItem>): ScopeReadState<T, TItem> {
  const { path, field, validate, validateItem, one, deps = [], across } = options;
  const targetState = useConsoleTargetState();
  // Identified for the effect by the workspaces covered (`key`), not by the state object.
  const key = scopeKey(scopeForState(targetState, across));
  const [state, setState] = React.useState<{ key: string; attempt: number; depsKey: string; result: Omit<ScopeReadState<T, TItem>, "reload"> } | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const depsKey = JSON.stringify(deps);

  React.useEffect(() => {
    let live = true;
    const run = async (): Promise<void> => {
      const result = await readScoped<T, TItem>(path, validate, { list: { field, validateItem }, one, across });
      if (!live) return;
      setState({
        key, attempt, depsKey,
        result: {
          ...result,
          status: result.failure === null ? "ready" : result.failure.code === "target_required" ? "unaddressed" : "error",
        },
      });
    };
    void run();
    return () => {
      live = false;
    };
    // `scope` is identified by `key`; the validators and fetchers are module constants.
  }, [path, field, key, attempt, depsKey, validate, validateItem, one, across]);

  const reload = React.useCallback(() => { setAttempt((current) => current + 1); }, []);
  const current = state !== null && state.key === key && state.attempt === attempt && state.depsKey === depsKey ? state.result : null;
  return current === null
    ? { ...emptyRead(), status: "loading", reload }
    : { ...current, reload };
}

// ── the same route, each workspace on its own ────────────────────────────────

export type TargetReadStatus = "loading" | "ok" | "error" | "timeout";

export interface TargetRead<T> {
  /** `null` on a single-workspace instance, which addresses nothing. */
  readonly target: ConsoleTarget | null;
  readonly status: TargetReadStatus;
  readonly data: T | null;
  readonly error: string | null;
  readonly nextAction: string | undefined;
  readonly at: string | null;
}

/** One budget per workspace (§7: a source that has not answered in 3 seconds is reported, and its late answer is dropped). */
export const TARGET_READ_TIMEOUT_MS = 3_000;

/** The workspaces of a scope are read when the read starts; a single-workspace instance is one unaddressed read. */
function targetsOfScope(scope: ReadScope): readonly (ConsoleTarget | null)[] {
  return scope.kind === "single" ? [null] : scope.kind === "target" ? [scope.target] : scope.targets;
}

/** One workspace asked on its own, within one budget; a late answer is dropped. */
async function readOneTarget<T>(
  path: string,
  validate: (value: unknown) => T | null,
  options: { readonly target: ConsoleTarget | null; readonly signal?: AbortSignal; readonly timeoutMs: number; readonly one?: () => Promise<ApiResponse<T>> },
): Promise<TargetRead<T>> {
  const { target } = options;
  if (options.one !== undefined) {
    try {
      const response = await options.one();
      return response.success
        ? { target, status: "ok", data: response.data, error: null, nextAction: undefined, at: new Date().toISOString() }
        : { target, status: "error", data: null, error: response.error, nextAction: response.nextAction, at: new Date().toISOString() };
    } catch (error: unknown) {
      return { target, status: "error", data: null, error: error instanceof Error ? error.message : "unknown_error", nextAction: undefined, at: new Date().toISOString() };
    }
  }
  const controller = new AbortController();
  options.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs);
  try {
    const response = await request<T>(path, { signal: controller.signal, ...(target !== null ? { target } : {}) }, validate);
    const at = new Date().toISOString();
    if (timedOut) return { target, status: "timeout", data: null, error: null, nextAction: undefined, at };
    return response.success
      ? { target, status: "ok", data: response.data, error: null, nextAction: undefined, at }
      : { target, status: "error", data: null, error: response.error, nextAction: response.nextAction, at };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The same route asked of every readable workspace of the scope, in
 * parallel, each within one budget. A workspace that did not answer in time
 * is reported as such — its request is really cancelled — and what is known
 * about the others is returned once every one of them has answered.
 *
 * `one` is the route's own fetcher: for a single-workspace instance or the
 * one-target view the route is read through it, exactly as the page always did.
 */
export async function readTargets<T>(
  path: string,
  validate: (value: unknown) => T | null,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly one?: () => Promise<ApiResponse<T>>; readonly across?: boolean } = {},
): Promise<readonly TargetRead<T>[]> {
  const scope = readScopeForRead(options.across);
  const timeoutMs = options.timeoutMs ?? TARGET_READ_TIMEOUT_MS;
  return Promise.all(targetsOfScope(scope).map((target) => readOneTarget(path, validate, { target, signal: options.signal, timeoutMs, one: scope.kind !== "all" ? options.one : undefined })));
}

export interface TargetReadsState<T> {
  /** One entry per workspace of the scope, in catalog order — `loading` until that workspace has answered. */
  readonly reads: readonly TargetRead<T>[];
  /** Every read of the scope has answered, each on its own terms. */
  readonly settled: boolean;
  readonly reload: () => void;
}

export interface TargetReadsOptions<T> {
  readonly path: string;
  readonly validate: (value: unknown) => T | null;
  readonly deps?: readonly unknown[];
  readonly timeoutMs?: number;
  /** The route's own fetcher: how one workspace answers (`readTargets`). */
  readonly one?: () => Promise<ApiResponse<T>>;
  /** The read is the scope's, even while a page inside it views one workspace (`ScopedReadOptions.across`). */
  readonly across?: boolean;
}

/**
 * The same route asked of every workspace of the scope, as a hook. Each
 * workspace's answer lands on its own — a slow one never holds back what the
 * others said — and an answer that lands after the scope or the parameters
 * moved is never shown under them.
 */
export function useTargetReads<T>(options: TargetReadsOptions<T>): TargetReadsState<T> {
  const { path, validate, deps = [], timeoutMs = TARGET_READ_TIMEOUT_MS, one, across } = options;
  const targetState = useConsoleTargetState();
  // Identified for the effect by the workspaces covered (`key`), not by the state object.
  const key = scopeKey(scopeForState(targetState, across));
  const [state, setState] = React.useState<{ key: string; attempt: number; depsKey: string; reads: readonly TargetRead<T>[] } | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const depsKey = JSON.stringify(deps);

  React.useEffect(() => {
    const controller = new AbortController();
    let live = true;
    const scope = readScopeForRead(across);
    const targets = targetsOfScope(scope);
    const fetchOne = scope.kind !== "all" ? one : undefined;
    setState({
      key, attempt, depsKey,
      reads: targets.map((target): TargetRead<T> => ({ target, status: "loading", data: null, error: null, nextAction: undefined, at: null })),
    });
    targets.forEach((target, index) => {
      void readOneTarget<T>(path, validate, { target, signal: controller.signal, timeoutMs, one: fetchOne }).then((read) => {
        if (!live) return;
        setState((previous) => (previous !== null && previous.key === key && previous.attempt === attempt && previous.depsKey === depsKey
          ? { ...previous, reads: previous.reads.map((entry, at) => (at === index ? read : entry)) }
          : previous));
      });
    });
    return () => {
      live = false;
      controller.abort();
    };
  }, [path, key, attempt, depsKey, timeoutMs, validate, one, across]);

  const reload = React.useCallback(() => { setAttempt((current) => current + 1); }, []);
  const current = state !== null && state.key === key && state.attempt === attempt && state.depsKey === depsKey ? state.reads : null;
  return { reads: current ?? [], settled: current !== null && current.every((read) => read.status !== "loading"), reload };
}
