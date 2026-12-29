/**
 * Reading across the workspaces of the current scope
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 / §4.2 / §7).
 *
 * The hooks every workbench page reads through, so that "which workspaces
 * am I seeing" is answered in ONE place:
 *
 * - `useScopeRead` — a list read. In the all-hosts scope it is the server's
 *   merged read: rows from every readable workspace, each stamped with the
 *   workspace it belongs to, plus every source's status. In the one-target
 *   view, or on a single-workspace instance, it is the same route answered by
 *   that one workspace, its rows stamped the same way (or not at all).
 * - `useTargetReads` — the SAME route asked of each workspace of the scope
 *   separately, within one budget each: for what is one workspace's own
 *   (a config card, a health view). Nothing is merged here, because nothing
 *   of one workspace's stands for another's.
 *
 * Both discard what arrives late (§4.2 "切换筛选时取消或丢弃旧请求"):
 * a read is tied to the scope and the parameters it started with, and an
 * answer that lands after they moved is dropped, never shown under them.
 */
import * as React from "react";
import { isPlainRecord, request } from "../api-client.js";
import {
  parseMergedRead,
  readItemSource,
  type ConsoleTarget,
  type ItemSource,
  type MergedSource,
} from "./console-target.js";
import { readScopeOf, useConsoleTargetState, type ReadScope } from "./console-target-store.js";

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

/** Identifies the workspaces a read covers; it changes whenever that set does. */
export function scopeKey(scope: ReadScope): string {
  if (scope.kind === "single") return "single";
  if (scope.kind === "target") return `target|${scope.target.workspaceRef}|${scope.target.bindingRevision}`;
  return `all|${scope.hostKind ?? ""}`;
}

export type ReadStatus = "loading" | "ready" | "error" | "unaddressed";

export interface ReadFailure {
  readonly message: string;
  readonly code: string | undefined;
  readonly nextAction: string | undefined;
}

/** The answer of one list read. Exactly one of `rows`-from-a-merge or `single` is meaningful, per `scope`. */
interface ReadResult<TData, TItem> {
  readonly status: ReadStatus;
  /** The rows of the scope, newest first as the server merged them. */
  readonly rows: readonly StampedRow<TItem>[];
  /** The one workspace's whole answer — the one-target view or a single-workspace instance. */
  readonly single: TData | null;
  /** Every workspace of the scope and what the read made of it; empty while loading or when nothing answered. */
  readonly sources: readonly MergedSource<TData>[];
  /** The summed counts of the merged read (a KNOWN lower bound while `partial` is true), by their field names. */
  readonly counts: Readonly<Record<string, unknown>>;
  readonly partial: boolean;
  readonly read: { readonly ok: number; readonly total: number } | null;
  /** Revision of the catalog this answer was served from (all-hosts scope only). */
  readonly bindingRevision: string | null;
  readonly asOf: string | null;
  readonly failure: ReadFailure | null;
}

export interface ScopeReadState<TData, TItem> extends ReadResult<TData, TItem> {
  readonly reload: () => void;
}

const failureOf = (response: { readonly error: string; readonly code?: string; readonly nextAction?: string }): ReadFailure => ({
  message: response.error, code: response.code, nextAction: response.nextAction,
});

/** A read that has not answered yet: nothing on screen. */
const loading = <TData, TItem>(): ReadResult<TData, TItem> => ({
  status: "loading", rows: [], single: null, sources: [], counts: {}, partial: false, read: null, bindingRevision: null, asOf: null, failure: null,
});

const failed = <TData, TItem>(status: "error" | "unaddressed", response: { readonly error: string; readonly code?: string; readonly nextAction?: string }): ReadResult<TData, TItem> => ({
  ...loading<TData, TItem>(), status, failure: failureOf(response),
});

export interface ScopeReadOptions<TData, TItem> {
  readonly path: string;
  /** The collection of the route the list is read from. */
  readonly field: string;
  /** The route's own response validator — applied to each workspace's whole answer. */
  readonly validate: (value: unknown) => TData | null;
  /** The validator of one record of that collection. */
  readonly validateItem: (value: unknown) => TItem | null;
  readonly itemsOf: (data: TData) => readonly TItem[];
  /** Re-read when any of these change (filters, paging). */
  readonly deps?: readonly unknown[];
}

/**
 * A list read across the workspaces of the current scope. The rows are
 * cleared as soon as a new read starts: content read for one scope or one
 * filter is never left on screen under another.
 */
export function useScopeRead<TData, TItem>(options: ScopeReadOptions<TData, TItem>): ScopeReadState<TData, TItem> {
  const { path, field, validate, validateItem, itemsOf, deps = [] } = options;
  const targetState = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(targetState), [targetState]);
  const key = scopeKey(scope);
  const [result, setResult] = React.useState<ReadResult<TData, TItem>>(() => loading<TData, TItem>());
  const [attempt, setAttempt] = React.useState(0);
  const depsKey = JSON.stringify(deps);

  React.useEffect(() => {
    // A new read: whatever was on screen belonged to another scope or filter.
    setResult(loading<TData, TItem>());
    const controller = new AbortController();
    let live = true;
    const run = async (): Promise<void> => {
      if (scope.kind === "all") {
        const response = await request(path, { signal: controller.signal }, (raw) =>
          parseMergedRead(raw, validate, mergedRowsValidator(field, validateItem)));
        if (!live) return;
        if (!response.success) {
          setResult(failed(response.code === "target_required" ? "unaddressed" : "error", response));
          return;
        }
        const { mergedLists, ...merged } = response.data;
        setResult({
          status: "ready", rows: mergedLists, single: null, sources: merged.sources, counts: merged.merged,
          partial: merged.partial, read: merged.read, bindingRevision: merged.bindingRevision, asOf: merged.asOf, failure: null,
        });
        return;
      }
      // The one-target view addresses the request with the selected target (the
      // store does); a single-workspace instance addresses nothing.
      const response = await request<TData>(path, { signal: controller.signal }, validate);
      if (!live) return;
      if (!response.success) {
        setResult(failed(response.code === "target_required" ? "unaddressed" : "error", response));
        return;
      }
      const source = scope.kind === "target" ? stampOfTarget(scope.target) : null;
      const at = new Date().toISOString();
      setResult({
        status: "ready",
        rows: itemsOf(response.data).map((row) => ({ row, source })),
        single: response.data,
        sources: source === null ? [] : [{ ...source, status: "ok", at, durationMs: 0, reason: null, message: null, nextAction: null, data: response.data }],
        counts: {}, partial: false, read: null, bindingRevision: null, asOf: at, failure: null,
      });
    };
    void run();
    return () => {
      live = false;
      controller.abort();
    };
    // `scope` is identified by `key`; the validators are module constants.
  }, [path, field, key, attempt, depsKey]);

  const reload = React.useCallback(() => { setAttempt((current) => current + 1); }, []);
  return { ...result, reload };
}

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

/** One budget per workspace (§7: a source that has not answered in 3 seconds is reported, and its late answer is dropped). */
export const TARGET_READ_TIMEOUT_MS = 3_000;

const loadingRead = <T,>(target: ConsoleTarget | null): TargetRead<T> => ({ target, status: "loading", data: null, error: null, nextAction: undefined, at: null });

/** What the per-workspace reads have answered so far. */
interface ReadsResult<T> {
  readonly reads: readonly TargetRead<T>[];
  readonly settled: boolean;
}

function patchRead<T>(previous: ReadsResult<T>, index: number, read: TargetRead<T>): ReadsResult<T> {
  const reads = [...previous.reads];
  reads[index] = read;
  return { ...previous, reads };
}

/**
 * The same route asked of every workspace of the scope on its own, in
 * parallel, each within one budget. A workspace that did not answer in time
 * is reported as such — its request is really cancelled — and what is known
 * about the others is shown.
 */
export function useTargetReads<T>(options: TargetReadsOptions<T>): TargetReadsState<T> {
  const { path, validate, deps = [], timeoutMs = TARGET_READ_TIMEOUT_MS } = options;
  const targetState = useConsoleTargetState();
  const scope = React.useMemo(() => readScopeOf(targetState), [targetState]);
  const key = scopeKey(scope);
  const [state, setState] = React.useState<ReadsResult<T>>({ reads: [], settled: false });
  const [attempt, setAttempt] = React.useState(0);
  const depsKey = JSON.stringify(deps);

  React.useEffect(() => {
    // One read per workspace of the scope; a single-workspace instance is one unaddressed read.
    const targets: readonly (ConsoleTarget | null)[] = scope.kind === "single" ? [null] : scope.kind === "target" ? [scope.target] : scope.targets;
    const controllers = targets.map(() => new AbortController());
    let live = true;
    setState({ reads: targets.map((target) => loadingRead<T>(target)), settled: false });

    void Promise.all(targets.map(async (target, index) => {
      const controller = controllers[index] as AbortController;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const response = await request<T>(path, { signal: controller.signal, ...(target !== null ? { target } : {}) }, validate);
        if (!live) return;
        const at = new Date().toISOString();
        const read: TargetRead<T> = timedOut
          ? { target, status: "timeout", data: null, error: null, nextAction: undefined, at }
          : response.success
            ? { target, status: "ok", data: response.data, error: null, nextAction: undefined, at }
            : { target, status: "error", data: null, error: response.error, nextAction: response.nextAction, at };
        setState((previous) => patchRead(previous, index, read));
      } finally {
        clearTimeout(timer);
      }
    })).then(() => {
      if (live) setState((previous) => ({ ...previous, settled: true }));
    });
    return () => {
      live = false;
      for (const controller of controllers) controller.abort();
    };
  }, [path, key, attempt, depsKey, timeoutMs]);

  const reload = React.useCallback(() => { setAttempt((current) => current + 1); }, []);
  return { ...state, reload };
}
