import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { fetchAlwaysOnPins, setPrincipleAlwaysOnPin, type AlwaysOnPinsViewData } from '../../api.js';
import { useConsoleTargetState } from '../../utils/console-target-store.js';
import type { TargetAddress } from '../../utils/console-target.js';

type View = { ids: ReadonlySet<string> | null; limit: number; busy: boolean; failed: boolean };
type Entry = { view: View; listeners: Set<() => void>; epoch: number; started: boolean; reading: boolean };
const entries = new Map<string, Entry>();
const empty = new Set<string>();
const initial: View = { ids: null, limit: 8, busy: false, failed: false };
function publish(e: Entry, view: View) {
  e.view = view;
  for (const listen of e.listeners) listen();
}
// Keep an in-flight PUT's entry until its result settles. A new subscriber
// of exactly the same binding must reuse that entry rather than read stale
// pre-commit state. Idle entries are still removed immediately.
function releaseUnused(key: string, e: Entry) {
  if (e.listeners.size || e.view.busy || entries.get(key) !== e) return;
  entries.delete(key);
  ++e.epoch;
  e.started = false;
  e.reading = false;
  e.view = initial;
}
function display(e: Entry, data: AlwaysOnPinsViewData) {
  publish(e, { ids: new Set(data.alwaysOnPrincipleIds), limit: data.softLimit, busy: false, failed: false });
}
async function read(e: Entry, target: TargetAddress | null) {
  if (e.view.busy || e.reading) return;
  e.reading = true;
  const epoch = ++e.epoch;
  e.started = true;
  publish(e, initial);
  try {
    const res = await fetchAlwaysOnPins(target);
    if (epoch !== e.epoch) return;
    if (res.success && res.data) display(e, res.data);
    else publish(e, { ...initial, failed: true });
  } catch { if (epoch === e.epoch) publish(e, { ...initial, failed: true }); }
  finally { if (epoch === e.epoch) e.reading = false; }
}

// Rows in the all-hosts catalog can share a principle id. Share only the
// transient view for the exact workspace and binding revision, never the id.
export function useAlwaysOnPins(refreshToken: unknown, rowTarget?: TargetAddress | null) {
  const shell = useConsoleTargetState();
  const selected = rowTarget ?? shell.target ?? shell.impliedTarget;
  const ref = selected?.workspaceRef;
  const revision = selected?.bindingRevision;
  const target = useMemo(() => ref && revision ? { workspaceRef: ref, bindingRevision: revision } : null, [ref, revision]);
  const key = target ? JSON.stringify([target.workspaceRef, target.bindingRevision]) : shell.scopeMode;
  const enabled = !!target || shell.scopeMode === 'single';
  const entry = useMemo(() => {
    const cached = entries.get(key);
    if (cached) return cached;
    const e: Entry = { view: initial, epoch: 0, listeners: new Set(), started: false, reading: false };
    entries.set(key, e);
    return e;
  }, [key]);
  const subscribe = useCallback((listener: () => void) => {
    entries.set(key, entry);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      releaseUnused(key, entry);
    };
  }, [entry, key]);
  const state = useSyncExternalStore(subscribe, () => entry.view, () => initial);
  const previous = useRef<{ entry: Entry; token: unknown } | null>(null);
  useEffect(() => {
    const refresh = previous.current?.entry === entry && previous.current.token !== refreshToken;
    previous.current = { entry, token: refreshToken };
    if (enabled && (!entry.started || refresh)) void read(entry, target);
  }, [entry, target, enabled, refreshToken]);

  async function togglePin(id: string) {
    if (!enabled || !entry.listeners.size || !entry.view.ids || entry.view.busy) return false;
    const pinned = !entry.view.ids.has(id);
    const epoch = ++entry.epoch;
    publish(entry, { ...entry.view, busy: true });
    try {
      const res = await setPrincipleAlwaysOnPin(id, pinned, target);
      if (epoch !== entry.epoch) return false;
      if (!res.success && res.code === 'request_timeout') {
        // The server may have committed. Do not infer failure or immediately
        // reread a potentially pre-commit state; let the Owner retry the read.
        publish(entry, { ...initial, failed: true });
        return false;
      }
      if (!res.success || !res.data) throw new Error(res.success ? 'No pin state returned' : res.error);
      display(entry, res.data);
      return entry.listeners.size > 0;
    } catch (err) {
      if (epoch !== entry.epoch) return false;
      publish(entry, initial);
      if (!entry.listeners.size) return false;
      void read(entry, target);
      throw err;
    } finally {
      releaseUnused(key, entry);
    }
  }
  return { pinnedIds: state.ids ?? empty, pinSoftLimit: state.limit,
    pinReady: state.ids !== null, pinBusy: state.busy, pinReadFailed: state.failed,
    retryPinRead: () => { if (enabled && entry.view.failed) void read(entry, target); }, togglePin };
}
