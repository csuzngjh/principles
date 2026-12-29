/**
 * What a read across workspaces could and could not see
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.2 "WorkBuddy 暂不可读，另两个
 * 宿主可用 → 总数显示「已读取 2/3」，列出失败原因、时间和重试入口；未知不能
 * 填 0"; §7.1).
 *
 * Quiet when every workspace answered. When some did not, it says how many
 * did, names each that did not with the reason and the time, and offers the
 * retry — in words, never by color alone. It never says "0": a count is
 * printed only together with how many workspaces it was taken over.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import type { MergedSource } from "../../utils/console-target.js";
import { scopeTargets, type ConsoleCatalog } from "../../utils/console-target.js";

type Translate = (key: string, options?: Record<string, unknown>) => string;

const timeOf = (iso: string): string => {
  const parsed = new Date(iso);
  // 24-hour everywhere, like the rail — a locale's AM/PM must not change what a test can pin.
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
};

/**
 * Why one workspace could not be read, in words: a reason that has its own
 * words is named by them (a workspace that was never initialized is not
 * "unread"), otherwise by what kind of failure it is.
 */
function sourceReasonLabel(source: MergedSource<unknown>, t: Translate): string {
  const reason = source.status === "ok" ? null : (source.reason ?? "unknown");
  const byStatus = t(`components.scope.reason.${source.status}`, { defaultValue: reason });
  return reason === null ? byStatus : t(`components.scope.reasonCode.${reason}`, { defaultValue: byStatus });
}

/** Why one workspace could not be read, in words that name it — the same words wherever a page lists what it could not see. */
export function sourceFailureText(source: MergedSource<unknown>, t: Translate): string {
  return t("components.scope.sourceFailed", { name: source.workspaceName, reason: sourceReasonLabel(source, t) });
}

export function SourceReason({ source }: { source: MergedSource<unknown> }) {
  const { t } = useTranslation();
  const reason = source.status === "ok" ? null : (source.reason ?? "unknown");
  return (
    <span data-testid="source-failed" data-status={source.status} data-reason={reason}>
      {t("components.scope.sourceFailed", { name: source.workspaceName, reason: sourceReasonLabel(source, t) })}
      {source.message ? ` — ${source.message}` : ""}
      {source.at ? ` (${timeOf(source.at)})` : ""}
    </span>
  );
}

export interface ReadScopeNoticeProps {
  /** The workspaces of the scope that did not answer. */
  readonly failed: readonly MergedSource<unknown>[];
  readonly read: { readonly ok: number; readonly total: number } | null;
  readonly onRetry: () => void;
  /** Set when the host tab names a host no workspace is bound to. */
  readonly unboundHost?: boolean;
  readonly catalog?: ConsoleCatalog | null;
}

export function ReadScopeNotice({ failed, read, onRetry, unboundHost = false, catalog = null }: ReadScopeNoticeProps) {
  const { t } = useTranslation();
  if (unboundHost) {
    return (
      <p className="text-[12px] leading-snug text-ink-3" data-testid="scope-unbound-host" role="status">
        {t("components.scope.unboundHost")}
      </p>
    );
  }
  if (read === null || failed.length === 0 || read.ok >= read.total) return null;
  // The host tab's own count: of the workspaces bound to this host, not of the whole installation.
  const label = read.total === 1 && catalog !== null && scopeTargets(catalog, null).length > 1
    ? t("components.scope.sourceFailedAlone", { name: failed[0]?.workspaceName ?? "" })
    : t("components.scope.readPartial", { ok: read.ok, total: read.total });
  return (
    <div
      role="status"
      data-testid="read-scope-notice"
      data-ok={read.ok}
      data-total={read.total}
      className="flex flex-wrap items-start gap-x-3 gap-y-1 rounded-[var(--radius-sm)] border border-line bg-paper-2/60 px-2.5 py-1.5 text-[12px] leading-snug text-ink-3"
    >
      <span className="font-medium text-ink-2">{label}</span>
      <ul className="flex min-w-0 flex-1 flex-col gap-0.5">
        {failed.map((source) => (
          <li key={source.workspaceRef} className="min-w-0 break-words">
            <SourceReason source={source} />
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={onRetry}
        className="text-gov underline underline-offset-2 hover:text-gov-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40"
      >
        {t("components.scope.retry")}
      </button>
    </div>
  );
}
