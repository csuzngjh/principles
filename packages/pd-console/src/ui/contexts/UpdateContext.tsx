/**
 * UpdateContext — app-level tracking for an in-flight PD self-update.
 *
 * Keeps the detached transaction polling, elapsed clock, and release-handover
 * watcher alive across tab/route switches inside the Console, and persists
 * the active transaction id in sessionStorage so a browser refresh (F5) or
 * re-entry reattaches seamlessly instead of losing progress.
 *
 * Standalone fallback: when `UpdatePage` is mounted outside `UpdateProvider`
 * (e.g. isolated unit tests), `useUpdateTracker()` falls back to a local hook
 * instance with identical semantics.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  fetchUpdateRecovery,
  fetchUpdateTransaction,
} from "../api.js";
import {
  isProcessId,
  validateUpdateRecovery,
  validateUpdateTransaction,
  type UpdateHandoverOwner,
  type UpdatePostInstallGuidanceData,
  type UpdateTransactionData,
  type UpdateTransactionProgress,
} from "../utils/validators.js";
import { reloadPage } from "../utils/page-reload.js";
import type { TransferSample } from "../pages/settings/update-progress.js";

// PRI-853: how often the tracker asks for the detached update's transaction,
// and how long one such poll may wait before it is abandoned.
export const TRANSACTION_POLL_INTERVAL_MS = 3_000;
export const TRANSACTION_POLL_TIMEOUT_MS = 15_000;
export const TRANSACTION_UNREADABLE_POLL_CEILING = 200;

export const HANDOVER_POLL_INTERVAL_MS = 1_000;
export const HANDOVER_POLL_TIMEOUT_MS = 8_000;
export const HANDOVER_POLL_LIMIT = 30;
export const COMPANION_HANDOVER_POLL_LIMIT = 90;
export const MANUAL_HANDOVER_POLL_INTERVAL_MS = 3_000;
export const MANUAL_HANDOVER_POLL_LIMIT = 100;
export const ELAPSED_TICK_MS = 1_000;

const ACTIVE_UPDATE_STORAGE_KEY = "pd-console:active-update";
const UPDATED_VERSION_STORAGE_KEY = "pd-console:updated-version";

/** A running update as last read from the transaction endpoint. */
export interface InProgressUpdate {
  readonly transactionId: string;
  readonly lastState: string | null;
  readonly startedAt: string | null;
  readonly lastAt: string | null;
  readonly progress: UpdateTransactionProgress | null;
  /** The console process answering; undefined until a poll reports one. */
  readonly serverPid: number | undefined;
  /** Who will switch that process to the new release; undefined until a poll says. */
  readonly handover: UpdateHandoverOwner | undefined;
  /** Consecutive polls that could not read the transaction. */
  readonly unreadablePolls: number;
  /** The previous download sample; a transfer rate is measured from it. */
  readonly transferFrom: TransferSample | null;
}

/**
 * A confirmed update, waiting for the console process to become the new
 * release. `owner` is `'manual'` when nobody will do it: the page has already
 * asked for a restart and only keeps looking, so a tab follows the Owner's
 * restart instead of staying on the old version.
 */
export interface HandoverWait {
  readonly transactionId: string;
  readonly version: string;
  readonly predecessorPid: number | undefined;
  readonly owner: UpdateHandoverOwner;
  readonly pollMs: number;
  readonly limit: number;
}

export interface UpdateResultState {
  success: boolean;
  refusal?: boolean;
  message: string;
  newVersion?: string;
  fromVersion?: string;
  requiresRestart?: boolean;
  reason?: string;
  nextAction?: string;
  gatewayNotice?: string;
  /**
   * PRI-1376: the per-host post-update manual steps the installer journaled on
   * the confirmed transaction. Present ONLY when the journal carried them —
   * the page then renders the "接下来你要做什么" panel, an older journal
   * simply leaves the panel out.
   */
  postInstall?: UpdatePostInstallGuidanceData;
}

interface StoredActiveUpdate {
  readonly transactionId: string;
  readonly acceptedServerPid?: number;
}

function readStoredActiveUpdate(): StoredActiveUpdate | null {
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_UPDATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    let transactionId: string | undefined;
    let acceptedServerPid: number | undefined;
    for (const [key, val] of Object.entries(parsed)) {
      if (key === "transactionId" && typeof val === "string" && val.length > 0) {
        transactionId = val;
      } else if (key === "acceptedServerPid" && isProcessId(val)) {
        acceptedServerPid = val;
      }
    }
    if (transactionId === undefined) return null;
    return {
      transactionId,
      ...(acceptedServerPid !== undefined ? { acceptedServerPid } : {}),
    };
  } catch {
    return null;
  }
}

function writeStoredActiveUpdate(value: StoredActiveUpdate): void {
  try {
    window.sessionStorage.setItem(ACTIVE_UPDATE_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Ignore storage quota / privacy-mode errors; live polling still works.
  }
}

function clearStoredActiveUpdate(): void {
  try {
    window.sessionStorage.removeItem(ACTIVE_UPDATE_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function saveUpdatedVersionBanner(version: string): void {
  if (!version) return;
  try {
    window.sessionStorage.setItem(UPDATED_VERSION_STORAGE_KEY, version);
  } catch {
    // Ignore storage errors.
  }
}

function readUpdatedVersionBanner(): string | null {
  try {
    const value = window.sessionStorage.getItem(UPDATED_VERSION_STORAGE_KEY);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function clearUpdatedVersionBanner(): void {
  try {
    window.sessionStorage.removeItem(UPDATED_VERSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export interface UpdateTrackerContextValue {
  readonly inProgress: InProgressUpdate | null;
  readonly polling: boolean;
  readonly handoverWait: HandoverWait | null;
  readonly nowMs: number;
  readonly updateResult: UpdateResultState | null;
  readonly recentlyUpdatedVersion: string | null;
  setUpdateResult: (value: UpdateResultState | null) => void;
  startTracking: (transactionId: string, serverPid?: number) => void;
  attachFromRecovery: (active: UpdateTransactionData) => void;
  resumePolling: () => void;
  dismissRecentlyUpdated: () => void;
  registerReloadAfterUpdate: (fn: (() => Promise<boolean>) | null) => void;
}

const UpdateContext = createContext<UpdateTrackerContextValue | null>(null);

function useUpdateTrackerState(options: { readonly enableGlobalDiscovery: boolean }): UpdateTrackerContextValue {
  const { enableGlobalDiscovery } = options;
  const { t } = useTranslation();

  const [inProgress, setInProgress] = useState<InProgressUpdate | null>(null);
  const [polling, setPolling] = useState(false);
  const [handoverWait, setHandoverWait] = useState<HandoverWait | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [updateResult, setUpdateResult] = useState<UpdateResultState | null>(null);
  const [recentlyUpdatedVersion, setRecentlyUpdatedVersion] = useState<string | null>(() =>
    enableGlobalDiscovery ? readUpdatedVersionBanner() : null,
  );

  const previousTransfer = useRef<TransferSample | null>(null);
  const acceptedServerPid = useRef<number | undefined>(undefined);
  const reloadAfterUpdateRef = useRef<(() => Promise<boolean>) | null>(null);

  const registerReloadAfterUpdate = useCallback((fn: (() => Promise<boolean>) | null) => {
    reloadAfterUpdateRef.current = fn;
  }, []);

  const triggerReloadAfterUpdate = useCallback(async () => {
    const fn = reloadAfterUpdateRef.current;
    if (fn === null) return;
    if (!(await fn())) {
      toast.error(t("pages.update.checkFailed"));
    }
  }, [t]);

  const showRestartRequired = useCallback(async (version: string, postInstall?: UpdatePostInstallGuidanceData): Promise<void> => {
    setUpdateResult({
      success: true,
      message: t("pages.update.inProgressConfirmed", { version }),
      requiresRestart: true,
      ...(postInstall !== undefined ? { postInstall } : {}),
    });
    await triggerReloadAfterUpdate();
  }, [t, triggerReloadAfterUpdate]);

  const startTracking = useCallback((transactionId: string, serverPid?: number) => {
    setHandoverWait(null);
    previousTransfer.current = null;
    acceptedServerPid.current = isProcessId(serverPid) ? serverPid : undefined;
    if (enableGlobalDiscovery) {
      writeStoredActiveUpdate({
        transactionId,
        ...(acceptedServerPid.current !== undefined ? { acceptedServerPid: acceptedServerPid.current } : {}),
      });
    }
    setInProgress({
      transactionId,
      lastState: null,
      startedAt: null,
      lastAt: null,
      progress: null,
      serverPid: undefined,
      handover: undefined,
      unreadablePolls: 0,
      transferFrom: null,
    });
    setPolling(true);
  }, [enableGlobalDiscovery]);

  const attachFromRecovery = useCallback((active: UpdateTransactionData) => {
    if (!active.transactionId || active.terminal) return;
    setInProgress((current) => {
      if (current !== null && current.transactionId === active.transactionId) {
        return current;
      }
      previousTransfer.current = active.progress?.bytesReceived !== undefined
        ? { atMs: Date.now(), bytes: active.progress.bytesReceived }
        : null;
      if (acceptedServerPid.current === undefined && isProcessId(active.serverPid)) {
        acceptedServerPid.current = active.serverPid;
      }
      if (enableGlobalDiscovery) {
        writeStoredActiveUpdate({
          transactionId: active.transactionId,
          ...(acceptedServerPid.current !== undefined ? { acceptedServerPid: acceptedServerPid.current } : {}),
        });
      }
      return {
        transactionId: active.transactionId,
        lastState: active.lastState,
        startedAt: active.startedAt ?? null,
        lastAt: active.lastAt ?? null,
        progress: active.progress ?? null,
        serverPid: active.serverPid,
        handover: active.handover,
        unreadablePolls: 0,
        transferFrom: null,
      };
    });
    setHandoverWait(null);
    setPolling(true);
  }, [enableGlobalDiscovery]);

  const resumePolling = useCallback(() => {
    setPolling(true);
  }, []);

  const dismissRecentlyUpdated = useCallback(() => {
    setRecentlyUpdatedVersion(null);
    if (enableGlobalDiscovery) clearUpdatedVersionBanner();
  }, [enableGlobalDiscovery]);

  // Announce a just-completed update globally (e.g. if the browser reloaded
  // while the user was on /focus rather than /update) and clear storage once
  // mounted so StrictMode double-init never drops the banner.
  const announcedUpdatedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enableGlobalDiscovery || recentlyUpdatedVersion === null) return;
    clearUpdatedVersionBanner();
    if (announcedUpdatedVersionRef.current === recentlyUpdatedVersion) return;
    announcedUpdatedVersionRef.current = recentlyUpdatedVersion;
    toast.success(t("pages.update.updatedBanner", { version: recentlyUpdatedVersion }));
  }, [enableGlobalDiscovery, recentlyUpdatedVersion, t]);

  // Global startup discovery: reattach across F5 refresh or a newly opened tab
  // if an update transaction is already running in the background.
  useEffect(() => {
    if (!enableGlobalDiscovery) return;
    let cancelled = false;

    const stored = readStoredActiveUpdate();
    if (stored !== null) {
      startTracking(stored.transactionId, stored.acceptedServerPid);
      return;
    }

    void fetchUpdateRecovery().then((result) => {
      if (cancelled || !result.success) return;
      const recovery = validateUpdateRecovery(result.data);
      const active = recovery?.activeTransactions?.[0];
      if (active !== undefined && !active.terminal) {
        attachFromRecovery(active);
      }
    }).catch(() => {
      // Best-effort discovery on app mount; UpdatePage still runs its own fetch.
    });

    return () => {
      cancelled = true;
    };
  }, [enableGlobalDiscovery, startTracking, attachFromRecovery]);

  // Elapsed clock while an update runs.
  const updateRunning = inProgress !== null;
  useEffect(() => {
    if (!updateRunning) return;
    const timer = setInterval(() => setNowMs(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [updateRunning]);

  // PRI-853: poll the detached update's transaction until a terminal phase.
  const trackedTransactionId = inProgress?.transactionId ?? null;
  useEffect(() => {
    if (trackedTransactionId === null || !polling) return;
    const transactionId = trackedTransactionId;
    let cancelled = false;
    let inFlight = false;
    let unreadablePolls = 0;
    let predecessorPid: number | undefined = acceptedServerPid.current;

    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const result = await fetchUpdateTransaction(transactionId, TRANSACTION_POLL_TIMEOUT_MS);
        if (cancelled) return;
        const tx = result.success ? validateUpdateTransaction(result.data) : null;
        if (tx === null || !tx.exists) {
          unreadablePolls += 1;
          if (unreadablePolls >= TRANSACTION_UNREADABLE_POLL_CEILING) {
            setPolling(false);
            if (enableGlobalDiscovery) clearStoredActiveUpdate();
            return;
          }
          const lostContactPolls = unreadablePolls;
          setInProgress((current) => (current === null || current.transactionId !== transactionId
            ? current
            : { ...current, unreadablePolls: lostContactPolls }));
          return;
        }
        unreadablePolls = 0;
        predecessorPid ??= tx.serverPid;
        const received = tx.progress?.bytesReceived;
        const previousSample = previousTransfer.current;
        const transferFrom = received !== undefined && previousSample !== null && previousSample.bytes !== received
          ? previousSample
          : null;
        previousTransfer.current = received === undefined ? null : { atMs: Date.now(), bytes: received };
        setInProgress({
          transactionId,
          lastState: tx.lastState,
          startedAt: tx.startedAt ?? null,
          lastAt: tx.lastAt ?? null,
          progress: tx.progress ?? null,
          serverPid: tx.serverPid,
          handover: tx.handover,
          unreadablePolls: 0,
          transferFrom,
        });
        if (!tx.terminal) return;

        setPolling(false);
        setInProgress(null);

        if (tx.lastState === "confirmed") {
          toast.success(t("pages.update.fullUpdateSuccess"));
          const version = tx.productVersion ?? "";
          const owner = tx.handover ?? "manual";
          if (owner !== "manual" && tx.serverPid !== undefined && tx.serverPid !== predecessorPid) {
            if (enableGlobalDiscovery) {
              clearStoredActiveUpdate();
              if (version) saveUpdatedVersionBanner(version);
            }
            reloadPage();
            return;
          }
          if (owner === "manual" && enableGlobalDiscovery) {
            clearStoredActiveUpdate();
          }
          setHandoverWait(owner === "manual"
            ? { transactionId, version, predecessorPid, owner, pollMs: MANUAL_HANDOVER_POLL_INTERVAL_MS, limit: MANUAL_HANDOVER_POLL_LIMIT }
            : {
                transactionId,
                version,
                predecessorPid,
                owner,
                pollMs: HANDOVER_POLL_INTERVAL_MS,
                limit: owner === "companion" ? COMPANION_HANDOVER_POLL_LIMIT : HANDOVER_POLL_LIMIT,
              });
          if (owner === "manual") await showRestartRequired(version, tx.postInstall);
          return;
        }
        if (enableGlobalDiscovery) clearStoredActiveUpdate();
        setUpdateResult({ success: false, message: t("pages.update.inProgressEnded", { state: tx.lastState ?? "" }) });
        await triggerReloadAfterUpdate();
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(() => void tick(), TRANSACTION_POLL_INTERVAL_MS);
    void tick();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [trackedTransactionId, polling, t, enableGlobalDiscovery, triggerReloadAfterUpdate, showRestartRequired]);

  // Release handover watcher.
  const handoverTarget = handoverWait;
  useEffect(() => {
    if (!handoverTarget) return;
    const { transactionId, version, predecessorPid, owner, pollMs, limit } = handoverTarget;
    let cancelled = false;
    let inFlight = false;
    let polls = 0;
    // PRI-1376: the latest guidance the transaction reported, so the
    // give-up path can still tell the Owner what to do next.
    let lastPostInstall: UpdatePostInstallGuidanceData | undefined;

    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        polls += 1;
        if (polls > limit) {
          cancelled = true;
          clearInterval(timer);
          setHandoverWait(null);
          if (enableGlobalDiscovery) clearStoredActiveUpdate();
          if (owner !== "manual") await showRestartRequired(version, lastPostInstall);
          return;
        }
        const result = await fetchUpdateTransaction(transactionId, HANDOVER_POLL_TIMEOUT_MS);
        if (cancelled) return;
        const tx = result.success ? validateUpdateTransaction(result.data) : null;
        if (tx !== null && tx.postInstall !== undefined) lastPostInstall = tx.postInstall;
        if (tx !== null && tx.exists && tx.serverPid !== undefined && tx.serverPid !== predecessorPid) {
          cancelled = true;
          if (enableGlobalDiscovery) {
            clearStoredActiveUpdate();
            if (version) saveUpdatedVersionBanner(version);
          }
          reloadPage();
        }
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(() => void tick(), pollMs);
    void tick();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [handoverTarget, enableGlobalDiscovery, showRestartRequired]);

  return useMemo<UpdateTrackerContextValue>(() => ({
    inProgress,
    polling,
    handoverWait,
    nowMs,
    updateResult,
    recentlyUpdatedVersion,
    setUpdateResult,
    startTracking,
    attachFromRecovery,
    resumePolling,
    dismissRecentlyUpdated,
    registerReloadAfterUpdate,
  }), [
    inProgress,
    polling,
    handoverWait,
    nowMs,
    updateResult,
    recentlyUpdatedVersion,
    startTracking,
    attachFromRecovery,
    resumePolling,
    dismissRecentlyUpdated,
    registerReloadAfterUpdate,
  ]);
}

export function UpdateProvider({ children }: { children: ReactNode }) {
  const value = useUpdateTrackerState({ enableGlobalDiscovery: true });
  return <UpdateContext.Provider value={value}>{children}</UpdateContext.Provider>;
}

/** Optional reader for chrome components (e.g. sidebar) that may mount without UpdateProvider in unit tests. */
export function useUpdateTrackerOptional(): UpdateTrackerContextValue | null {
  return useContext(UpdateContext);
}

/**
 * Returns the app-level update tracker when mounted under `UpdateProvider`, or
 * an isolated local tracker when `UpdatePage` is rendered standalone in tests.
 */
export function useUpdateTracker(): UpdateTrackerContextValue {
  const shared = useContext(UpdateContext);
  const local = useUpdateTrackerState({ enableGlobalDiscovery: false });
  return shared ?? local;
}
