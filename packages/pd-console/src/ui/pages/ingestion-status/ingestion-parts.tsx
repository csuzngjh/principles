/**
 * The small presentation pieces of 「采集健康」, shared by the page that views
 * one workspace and the overview that reads across workspaces.
 */
import { useTranslation } from "react-i18next";
import { CircleCheck, CircleAlert, CircleDashed } from "lucide-react";

export function StatusChip({ state }: { state: 'ENABLED' | 'DISABLED' | 'UNKNOWN' }) {
  const { t } = useTranslation();
  // Semantic theme tokens only (EP-13): text-gov = success accent, text-amber
  // = the project warning token (same as DebtPage), text-ink-3 = muted.
  const cls = state === 'ENABLED' ? 'text-gov' : state === 'DISABLED' ? 'text-ink-3' : 'text-amber';
  const Icon = state === 'ENABLED' ? CircleCheck : state === 'DISABLED' ? CircleDashed : CircleAlert;
  return (
    <span className={`inline-flex items-center gap-1 text-sm ${cls}`}>
      <Icon size={14} aria-hidden />
      {t(`pages.ingestionStatus.flag.${state}`)}
    </span>
  );
}

export function SummaryLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="text-sm">
      <span className="text-ink-3 block">{label}</span>
      <span className="text-ink-1 break-all">{value}</span>
    </div>
  );
}
