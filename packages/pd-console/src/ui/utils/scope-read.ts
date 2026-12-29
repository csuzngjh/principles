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
import { getConsoleTargetState, readScopeOf, useConsoleTargetState, type ReadScope } from "./console-target-store.js";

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
  return `all|${scope.hostKind ?? ""}`;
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
  { list, one }: ScopedReadOptions<T, TItem> = {},
): Promise<ScopedReadResult<T, TItem>> {
  const scope = readScopeOf(getConsoleTargetState());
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
}

/**
 * A list read across the workspaces of the current scope, as a hook. Nothing
 * is shown for a scope or a filter that was just left: only a result of the
 * current one.
 */
export function useScopeRead<T, TItem>(options: ScopeReadOptions<T, TItem>): ScopeReadState<T, TItem> {
  const { path, field, validate, validateItem, one, deps = [] } = options;
  const targetState = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(targetState), [targetState]);
  const key = scopeKey(scope);
  const [state, setState] = React.useState<{ key: string; attempt: number; depsKey: string; result: Omit<ScopeReadState<T, TItem>, "reload"> } | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const depsKey = JSON.stringify(deps);

  React.useEffect(() => {
    let live = true;
    const run = async (): Promise<void> => {
      const result = await readScoped<T, TItem>(path, validate, { list: { field, validateItem }, one });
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
  }, [path, field, key, attempt, depsKey, validate, validateItem, one]);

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

/**
 * The same route asked of every readable workspace of the scope, in
 * parallel, each within one budget. A workspace that did not answer in time
 * is reported as such — its request is really cancelled — and what is known
 * about the others is returned.
 */
export async function readTargets<T>(path: string, validate: (value: unknown) => T | null, options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {}): Promise<readonly TargetRead<T>[]> {
  const scope = readScopeOf(getConsoleTargetState());
  // One read per workspace of the scope; a single-workspace instance is one unaddressed read.
  const targets: readonly (ConsoleTarget | null)[] = scope.kind === "single" ? [null] : scope.kind === "target" ? [scope.target] : scope.targets;
  const timeoutMs = options.timeoutMs ?? TARGET_READ_TIMEOUT_MS;
  return Promise.all(targets.map(async (target): Promise<TargetRead<T>> => {
    const controller = new AbortController();
    options.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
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
  }));
}

export interface TargetReadsState<T> {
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
}

export function useTargetReads<T>(options: TargetReadsOptions<T>): TargetReadsState<T> {
  const { path, validate, deps = [], timeoutMs = TARGET_READ_TIMEOUT_MS } = options;
  const targetState = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(targetState), [targetState]);
  const key = scopeKey(scope);
  const [state, setState] = React.useState<{ key: string; attempt: number; depsKey: string; reads: readonly TargetRead<T>[] } | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const depsKey = JSON.stringify(deps);

  React.useEffect(() => {
    const controller = new AbortController();
    let live = true;
    void readTargets<T>(path, validate, { signal: controller.signal, timeoutMs }).then((reads) => {
      if (live) setState({ key, attempt, depsKey, reads });
    });
    return () => {
      live = false;
      controller.abort();
    };
  }, [path, key, attempt, depsKey, timeoutMs, validate]);

  const reload = React.useCallback(() => { setAttempt((current) => current + 1); }, []);
  const current = state !== null && state.key === key && state.attempt === attempt && state.depsKey === depsKey ? state.reads : null;
  return { reads: current ?? [], settled: current !== null, reload };
}
