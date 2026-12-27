import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { request } from "../../api-client.js";
import { SectionTitle } from "../../components/layout/section-title.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metric(value: unknown) {
  if (!record(value)) return null;
  const { yes, n, unknown } = value;
  if (typeof yes !== "number" || typeof n !== "number" || typeof unknown !== "number"
    || ![yes, n, unknown].every(x => Number.isSafeInteger(x) && x >= 0) || yes + unknown > n) return null;
  return { yes, n, unknown };
}

export function parseFollowUp(raw: unknown, id: string) {
  if (!record(raw) || raw.principleId !== id || raw.sourceKind !== "synthetic" || raw.coverage !== "complete") return null;
  const first = metric(raw.firstProactive);
  const again = metric(raw.firstRecurrence);
  const owner = metric(raw.ownerReintervention);
  const missed = metric(raw.missed);
  const end = metric(raw.terminalCompliant);
  if (!first || !again || !owner || !missed || !end || first.n !== again.n || first.n !== owner.n || first.n !== end.n
    || first.yes + again.yes + first.unknown !== first.n || first.unknown !== again.unknown) return null;
  return { first, again, owner, missed, end };
}

export function FollowUp({ principleId }: { principleId: string }) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<ReturnType<typeof parseFollowUp> | undefined>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void request("/api/rule-policy/follow-up?principleId=" + encodeURIComponent(principleId), { signal })
      .then(response => {
        if (!signal.aborted) setSummary(response.success ? parseFollowUp(response.data, principleId) : null);
      }).catch(() => { if (!signal.aborted) setSummary(null); });
    return () => controller.abort();
  }, [principleId]);

  return <section className="mb-8" data-testid="principle-follow-up">
    <SectionTitle>{t("followUp.title")}</SectionTitle>
    {summary === undefined ? t("common.loading") : summary === null ? t("followUp.unavailable") : <>
      <p>{t("followUp.synthetic")}</p>
      <p>{t("followUp.summary", Object.fromEntries(Object.entries(summary).map(([name, m]) =>
        [name, m.n === 0 ? t("followUp.none") : t("followUp.metric", m)])))}</p>
    </>}
  </section>;
}
