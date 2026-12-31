import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RedactedRuntimeProfileSummary } from "../../api.js";
import { enumLabel } from "../../utils/enum-labels.js";

interface FallbackRuntimeSelectorProps {
  current: readonly string[];
  defaultRuntimeId: string;
  profiles: RedactedRuntimeProfileSummary[];
  onSave: (profiles: string[]) => void;
  saving: boolean;
}

/** Explicitly save the ordered list; no automatic model activation or probing. */
export function FallbackRuntimeSelector({
  current, defaultRuntimeId, profiles, onSave, saving,
}: FallbackRuntimeSelectorProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState([...current]);
  const eligible = profiles.filter(p => p.type === "pi-ai" && p.id !== defaultRuntimeId);
  const options = eligible.filter(p => !draft.includes(p.id));
  const changed = JSON.stringify(draft) !== JSON.stringify(current);
  const label = (id: string) => {
    const p = profiles.find(item => item.id === id);
    return p ? `${p.label} (${p.id}) — ${enumLabel("readiness", p.readiness, t)}` : id;
  };
  const reorder = (index: number, step: -1 | 1) => {
    const next = [...draft];
    const [id] = next.splice(index, 1);
    if (id === undefined) return;
    next.splice(index + step, 0, id);
    setDraft(next);
  };
  return (
    <div className="bg-panel border border-line rounded-[6px] px-[18px] py-[14px] mt-3">
      <h3 className="text-subtitle font-medium text-ink">{t("pages.controlCenter.fallbackRuntimeTitle")}</h3>
      <p className="text-ink-3 text-body leading-relaxed mt-2 mb-3">
        {t("pages.controlCenter.fallbackRuntimeDescription")}
      </p>
      {draft.length === 0 && <p className="text-caption text-ink-3 mb-2">{t("pages.controlCenter.fallbackRuntimeEmpty")}</p>}
      <ol className="space-y-2">
        {draft.map((id, index) => (
          <li key={id} className="flex flex-wrap items-center gap-2 text-caption text-ink">
            <span className="break-all flex-1">{index + 1}. {label(id)}</span>
            <button type="button" disabled={saving || index === 0} onClick={() => reorder(index, -1)}
              className="border border-line rounded-[3px] px-2 py-1 disabled:opacity-50"
              aria-label={t("pages.controlCenter.fallbackRuntimeMoveUp", { id })}>↑</button>
            <button type="button" disabled={saving || index === draft.length - 1} onClick={() => reorder(index, 1)}
              className="border border-line rounded-[3px] px-2 py-1 disabled:opacity-50"
              aria-label={t("pages.controlCenter.fallbackRuntimeMoveDown", { id })}>↓</button>
            <button type="button" disabled={saving} onClick={() => setDraft(draft.filter(item => item !== id))}
              className="border border-line rounded-[3px] px-2 py-1 disabled:opacity-50"
              aria-label={t("pages.controlCenter.fallbackRuntimeRemove", { id })}>×</button>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2 mt-3">
        <select value="" disabled={saving || draft.length >= 3 || options.length === 0}
          className="bg-surface border border-line rounded-[3px] px-3 py-[6px] text-caption text-ink disabled:opacity-50"
          aria-label={t("pages.controlCenter.fallbackRuntimeAdd")}
          onChange={e => {
            const id = e.target.value;
            if (draft.length < 3 && options.some(p => p.id === id)) setDraft([...draft, id]);
          }}>
          <option value="">{t("pages.controlCenter.fallbackRuntimeAdd")}</option>
          {options.map(p => <option key={p.id} value={p.id}>{label(p.id)}</option>)}
        </select>
        <button type="button" disabled={saving || !changed} onClick={() => onSave(draft)}
          className="border border-gov bg-gov text-paper rounded-[3px] px-[16px] py-[6px] text-caption font-medium disabled:opacity-50">
          {saving ? t("pages.controlCenter.saving") : t("pages.controlCenter.fallbackRuntimeSave")}
        </button>
      </div>
    </div>
  );
}
