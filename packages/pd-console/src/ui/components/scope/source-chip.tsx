/**
 * Which workspace a row comes from
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.2 "每项显示来源宿主", §4.2
 * "资源引用"): the host names of the workspace a merged row belongs to.
 *
 * A host name alone is enough to tell rows apart — until two workspaces of
 * the scope share a host (two Codex projects). Then the chip also names the
 * workspace, because `hostKind` marks a host and never replaces the
 * workspace key. Nothing is rendered on a single-workspace instance, where
 * every row is the one workspace's.
 */
import * as React from "react";
import { useTranslation } from "react-i18next";
import type { ItemSource } from "../../utils/console-target.js";
import { useReadScope } from "../../utils/console-target-store.js";

export function SourceChip({ source, className }: { source: ItemSource | null; className?: string }) {
  const { t } = useTranslation();
  const scope = useReadScope();
  if (source === null) return null;
  const hosts = source.workspaceHostKinds.map((host) => t(`components.consoleTarget.hosts.${host}`, { defaultValue: host }));
  // Other readable workspaces of the scope that share one of this row's hosts.
  const ambiguous = scope.kind === "all"
    && scope.targets.some((target) => target.workspaceRef !== source.workspaceRef && target.hostKinds.some((host) => source.workspaceHostKinds.includes(host)));
  return (
    <span
      data-testid="source-chip"
      title={source.workspaceName}
      className={`inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] border border-line/70 bg-paper-2/60 px-1.5 py-0.5 text-[11px] leading-snug text-ink-3 ${className ?? ""}`.trim()}
    >
      <span>{hosts.join(" / ")}</span>
      {ambiguous && <span className="truncate font-mono text-ink-4">{source.workspaceName}</span>}
    </span>
  );
}
