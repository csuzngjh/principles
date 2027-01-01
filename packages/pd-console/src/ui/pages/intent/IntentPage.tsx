import { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Compass, Focus, Lightbulb, OctagonPause, RotateCcw, Shield, Target } from "lucide-react";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { StatePanel } from "../../components/ui/state-panel.js";
import { describeApiError } from "../../utils/technical-detail.js";
import {
  applyIntentProposal,
  dismissIntentProposal,
  escalateIntentToRulehost,
  fetchIntentContent,
  fetchIntentDecisionSummary,
  fetchIntentProposals,
  fetchIntentSummary,
  fetchIntentVersions,
  rollbackIntentVersion,
} from "../../api.js";
import type {
  IntentDecisionSummaryData,
  IntentDocWarningData,
  IntentProposalItemData,
  IntentSummaryData,
  IntentVersionEntry,
} from "../../api.js";
import { IntentEditor, CreateIntentButton, EditButton } from "./IntentOnboarding.js";
import { computeVersionDiff } from "@principles/core/runtime/intent-browser";
import { getConsoleTargetState, readScopeOf, useReadScope } from "../../utils/console-target-store.js";
import { formatDate } from "../../utils/format-date.js";

// ── Page state ────────────────────────────────────────────────────────────────

type PageState = "loading" | "loaded" | "error";

// ── Sub-components ────────────────────────────────────────────────────────────

function EditEntry({ filePath }: { filePath: string }) {
  const { t } = useTranslation();
  // SPEC §22.1.1 line 1402: Intent Page must show "edit INTENT.md 入口".
  // INTENT.md is Owner-owned; PD never auto-modifies it. This entry only
  // surfaces the file path so the Owner can edit it in their own editor.
  return (
    <div className="bg-panel border border-line rounded-[6px] p-4">
      <h3 className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3 mb-2">
        {t("pages.intent.editEntry.title")}
      </h3>
      <p className="text-ink-3 text-body leading-relaxed mb-2">
        {t("pages.intent.editEntry.description")}
      </p>
      <div className="flex items-center gap-2">
        <code className="text-[12px] text-ink-2 bg-surface border border-line rounded-[3px] px-2 py-1 break-all">
          {filePath}
        </code>
        <button
          type="button"
          onClick={() => {
            // Copy to clipboard — Owner pastes into their editor.
            void navigator.clipboard?.writeText(filePath);
          }}
          className="shrink-0 border border-line bg-surface text-ink-2 rounded-[3px] px-2 py-1 text-caption hover:border-line-2 transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
          aria-label={t("pages.intent.editEntry.copyAriaLabel")}
        >
          {t("pages.intent.editEntry.copy")}
        </button>
      </div>
    </div>
  );
}

/**
 * IntentStatusHero — SPEC §11.3 (PRI-1235).
 *
 * One line answering: is there valid content? How many sections are filled?
 * Five states with STRICT priority:
 *   1. Error   (!ok, reason read_error/parse_error/oversized)
 *   2. Missing (!found / reason not_found)
 *   3. Template Only / Incomplete / Configured (ok, by contentReadiness)
 *
 * Missing/Error can NEVER be displayed as Template Only — they are keyed off
 * found/ok/reason, not off contentReadiness.
 */
type IntentUiState = 'error' | 'missing' | 'templateOnly' | 'incomplete' | 'configured';

function deriveIntentUiState(summary: IntentSummaryData): IntentUiState {
  if (!summary.ok) {
    if (summary.reason === 'not_found') return 'missing';
    return 'error';
  }
  if (summary.contentReadiness === 'configured') return 'configured';
  if (summary.contentReadiness === 'incomplete') return 'incomplete';
  return 'templateOnly';
}

const INTENT_STATE_STYLE: Record<IntentUiState, string> = {
  error: 'border-red-200 text-red-700 bg-red-50',
  missing: 'border-line text-ink-3 bg-surface',
  templateOnly: 'border-amber/40 text-amber bg-amber/5',
  incomplete: 'border-gov/40 text-gov bg-gov/5',
  configured: 'border-emerald/40 text-emerald bg-emerald/5',
};

const HOST_LABELS: Record<'openclaw' | 'codex' | 'workbuddy', string> = {
  openclaw: 'OpenClaw',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
};

function IntentTelemetryBar({ summary }: { summary: IntentSummaryData }) {
  const { t } = useTranslation();
  const telemetry = summary.telemetry;
  const preview = summary.injectionPreview;
  if (!telemetry && !summary.workspaceName) return null;

  const observedHosts = preview?.observedHosts ?? [];
  const injectionText = !telemetry
    ? null
    : telemetry.telemetryStatus === 'no_logs'
      ? t('pages.intent.telemetry.noLogs')
      : telemetry.telemetryStatus === 'degraded'
        ? t('pages.intent.telemetry.degradedLogs')
        : t('pages.intent.telemetry.injections', { count: telemetry.injectionsTotal });

  const auditText = !telemetry
    ? null
    : telemetry.auditStatus === 'no_db'
      ? t('pages.intent.telemetry.noAuditDb')
      : telemetry.auditStatus === 'degraded'
        ? t('pages.intent.telemetry.degradedAudit')
        : t('pages.intent.telemetry.auditSummary', {
            aligned: telemetry.auditAligned,
            drifted: telemetry.auditDrifted,
          });

  return (
    <div
      className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[6px] border border-line bg-panel px-4 py-2.5 text-caption font-mono text-ink-2"
      data-testid="intent-telemetry-bar"
      aria-label={t('pages.intent.telemetry.ariaLabel')}
    >
      {summary.workspaceName && (
        <span className="font-semibold text-ink">{summary.workspaceName}</span>
      )}
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {observedHosts.length > 0 ? observedHosts.map((host) => (
          <span
            key={host}
            className="rounded-[3px] border border-line bg-surface px-1.5 py-0.5 text-[11px] text-ink-2"
          >
            {HOST_LABELS[host]}
          </span>
        )) : (
          <span className="text-ink-3">{t('pages.intent.telemetry.noHosts')}</span>
        )}
      </span>
      {injectionText && <span data-testid="intent-telemetry-injections">{injectionText}</span>}
      {auditText && <span data-testid="intent-telemetry-audit">{auditText}</span>}
      {telemetry?.auditStatus === 'available' && telemetry.auditDrifted > 0 && !summary.rulehostEscalationCandidates?.length &&
        <span data-testid="intent-audit-proof-gap">{preview?.effectiveLang === 'en'
          ? 'Historical counts only; no eligible current-version evidence pair (or an existing assessment).'
          : '偏离历史仅供参考；当前无符合条件的同版本证据对，或已有评估。'}</span>}
    </div>
  );
}

function IntentInjectionPreviewPanel({ summary }: { summary: IntentSummaryData }) {
  const { t } = useTranslation();
  const preview = summary.injectionPreview;
  if (!preview) return null;

  return (
    <details
      className="mt-6 rounded-[6px] border border-line bg-panel px-4 py-3"
      data-testid="intent-injection-preview"
    >
      <summary className="cursor-pointer text-body font-medium text-ink">
        {t('pages.intent.preview.toggle', { tokens: preview.estimatedTokens })}
      </summary>
      <div className="mt-3 space-y-2">
        <p className="text-caption font-mono text-ink-3">
          {t('pages.intent.preview.fileLabel', { file: preview.effectiveFile })}
        </p>
        {preview.runtimeEffectiveFile && preview.runtimeEffectiveFile !== preview.effectiveFile && (
          <p className="text-caption text-amber" data-testid="intent-runtime-file-mismatch">
            {t('pages.intent.preview.runtimeFileMismatch', {
              file: preview.runtimeEffectiveFile,
            })}
          </p>
        )}
        {preview.text.length > 0 ? (
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-[4px] border border-line bg-surface p-3 text-[12px] font-mono text-ink-2">
            {preview.text}
          </pre>
        ) : (
          <p className="text-body text-ink-3">{t('pages.intent.preview.empty')}</p>
        )}
      </div>
    </details>
  );
}

function IntentStatusHero({ summary }: { summary: IntentSummaryData }) {
  const { t } = useTranslation();
  const state = deriveIntentUiState(summary);
  const labelKey = `pages.intent.status.${
    state === 'templateOnly' ? 'templateOnly' : state
  }`;
  return (
    <div className="flex flex-wrap items-center gap-3 mb-5" data-intent-state={state}>
      <span
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[3px] text-caption font-mono border ${INTENT_STATE_STYLE[state]}`}
        role="status"
        aria-label={t("pages.intent.status.ariaLabel")}
      >
        <span
          className={`w-1.5 h-1.5 rounded-full ${
            state === 'configured' || state === 'incomplete' ? 'bg-emerald' : state === 'error' ? 'bg-red-500' : 'bg-ink-4'
          }`}
          aria-hidden="true"
        />
        {t(labelKey)}
      </span>
      {summary.ok && (
        <span className="text-ink-2 text-body font-mono" data-testid="intent-section-count">
          {t("pages.intent.status.sectionCount", { count: summary.usableSectionCount })}
        </span>
      )}
    </div>
  );
}

/**
 * SectionStateChip — SPEC §11.4: each section shows whether it is filled,
 * template placeholder, or missing. States come from the SERVER projection
 * (Core classification); the UI never re-implements template matching.
 */
function SectionStateChip({ state }: { state: 'authored' | 'placeholder' | 'missing' | undefined }) {
  const { t } = useTranslation();
  if (state === undefined) return null;
  const resolved = state as 'authored' | 'placeholder' | 'missing';
  const style =
    resolved === 'authored'
      ? 'border-emerald/40 text-emerald bg-emerald/5'
      : resolved === 'placeholder'
        ? 'border-amber/40 text-amber bg-amber/5'
        : 'border-line text-ink-4 bg-surface';
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded-[2px] text-[11px] font-mono border shrink-0 ${style}`}>
      {t(`pages.intent.sectionStates.${resolved}`)}
    </span>
  );
}

/**
 * UsageCard — SPEC §11.7: a short, honest explanation of what Intent does
 * and what it is NOT (not a RuleCode, not host execution permission).
 */
function UsageCard() {
  const { t } = useTranslation();
  return (
    <section className="mt-8" aria-labelledby="section-usage">
      <SectionTitle id="section-usage">
        {t("pages.intent.usage.title")}
      </SectionTitle>
      <div className="bg-panel border border-line rounded-[6px] p-4">
        <ul className="space-y-1.5 mb-3">
          {[1, 2, 3, 4, 5].map((n) => (
            <li key={n} className="text-ink-2 text-body leading-relaxed flex items-start gap-2">
              <span className="text-gov mt-0.5" aria-hidden="true">•</span>
              {t(`pages.intent.usage.line${n}`)}
            </li>
          ))}
        </ul>
        <p className="text-ink-3 text-body leading-relaxed border-t border-line pt-3">
          {t("pages.intent.usage.note")}
        </p>
      </div>
    </section>
  );
}

function IntentIllustration({ className = "" }: { className?: string }) {
  return (
    <img
      src="/assets/intent-reflection.webp"
      alt=""
      width={960}
      height={640}
      decoding="async"
      className={`intent-illustration ${className}`}
    />
  );
}

function IntentReview({ storageKey }: { storageKey: string }) {
  const { t, i18n } = useTranslation();
  const [lastReview, setLastReview] = useState(() => {
    try {
      const value = localStorage.getItem(storageKey);
      return value !== null && Number.isFinite(Date.parse(value)) ? value : null;
    } catch {
      return null;
    }
  });
  const [saveError, setSaveError] = useState(false);
  const nextReview = lastReview === null ? null : new Date(lastReview);
  if (nextReview !== null) nextReview.setDate(nextReview.getDate() + 30);

  function markReviewed() {
    const now = new Date().toISOString();
    try {
      localStorage.setItem(storageKey, now);
      setLastReview(now);
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }

  return (
    <aside data-testid="intent-review" className="min-w-0 overflow-hidden rounded-lg border border-line bg-panel">
      <div className="px-5 pt-5 md:px-7 md:pt-6">
        <h2 className="flex items-center gap-2 text-subtitle font-semibold text-ink">
          <RotateCcw size={18} className="shrink-0 text-gov" aria-hidden="true" />
          {t("pages.intent.review.title")}
        </h2>
        <p className="mt-2 text-body leading-relaxed text-ink-2">{t("pages.intent.review.prompt")}</p>
        <p className="mt-3 text-caption text-ink-3" role="status">
          {nextReview === null
            ? t("pages.intent.review.cadence")
            : t(nextReview.getTime() <= Date.now() ? "pages.intent.review.due" : "pages.intent.review.next", {
                date: formatDate(nextReview.toISOString(), i18n.language, { year: "numeric", month: "short", day: "numeric" }),
              })}
        </p>
        <button type="button" onClick={markReviewed} className="mt-4 rounded-md border border-line-2 px-3 py-2 text-body font-medium text-gov hover:bg-surface focus-visible:outline-2 focus-visible:outline-gov">
          {t("pages.intent.review.mark")}
        </button>
        {saveError && <p className="mt-2 text-caption text-danger" role="alert">{t("pages.intent.review.saveError")}</p>}
      </div>
      <IntentIllustration className="intent-illustration-review" />
    </aside>
  );
}

function NotFoundBanner({ onCreated, lang }: { onCreated: (openEditor: boolean) => void; lang: 'zh-CN' | 'en' }) {
  const { t } = useTranslation();
  return (
    <div className="grid items-center overflow-hidden rounded-lg border border-line bg-panel lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" data-intent-state="missing">
      <div className="p-6 md:p-8">
        <h2 className="mb-2 flex items-center gap-2 text-reading font-semibold text-ink">
          <Compass size={20} className="shrink-0 text-gov" aria-hidden="true" />
          {t("pages.intent.notFound.title")}
        </h2>
        <p className="text-ink-3 text-body leading-relaxed mb-3">
          {t("pages.intent.notFound.description")}
        </p>
        <ol className="mb-5 list-decimal space-y-2 pl-5 text-body text-ink-2">
          <li>{t("pages.intent.start.outcome")}</li>
          <li>{t("pages.intent.start.boundary")}</li>
          <li>{t("pages.intent.start.stop")}</li>
        </ol>
        <div>
          <CreateIntentButton onCreated={onCreated} showOnboarding={true} lang={lang} />
        </div>
      </div>
      <IntentIllustration className="intent-illustration-start" />
    </div>
  );
}

function OversizedBanner() {
  const { t } = useTranslation();
  return (
    <div className="bg-panel border border-amber/30 rounded-[6px] p-5">
      <h2 className="text-ink text-reading font-semibold mb-2">
        {t("pages.intent.oversized.title")}
      </h2>
      <p className="text-ink-3 text-body leading-relaxed mb-3">
        {t("pages.intent.oversized.description")}
      </p>
      <div className="font-mono text-[12px] text-ink-2 bg-surface border border-line rounded-[3px] px-3 py-2">
        {t("pages.intent.oversized.nextAction")}
      </div>
    </div>
  );
}

function WarningItem({ warning }: { warning: IntentDocWarningData }) {
  const { t } = useTranslation();
  // SPEC: warnings are rendered as governance hints via i18n code key,
  // not raw server-side English message text (P2 i18n fix).
  const labelKey = `pages.intent.warnings.${warning.code}`;
  return (
    <li className="flex items-start gap-2 text-ink-2 text-body">
      <span className="text-amber shrink-0 mt-0.5" aria-hidden="true">!</span>
      <span>
        <span className="font-medium">{t(labelKey)}</span>
        {warning.section && (
          <span className="text-ink-3 font-mono ml-2">[{warning.section}]</span>
        )}
      </span>
    </li>
  );
}

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-3">
      <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3 w-32 shrink-0">
        {label}
      </span>
      <span className="text-ink-2 text-[12px] font-mono break-all">{value}</span>
    </div>
  );
}

// ── Version history entry with section-level diff ────────────────────────────

interface VersionEntryProps {
  version: IntentVersionEntry;
  /** Content of the previous version (for diff). Empty string for the oldest version. */
  previousContent: string;
  /** Localized reason label */
  reasonLabel: string;
  /** Whether this entry should be expanded by default (e.g. newest version) */
  defaultExpanded?: boolean;
  /** Optional rollback callback (SPEC-PD-INTENT-ACTIVATION-V2-001 §5.2) */
  onRollback?: (versionId: string) => void;
  rollingBack?: boolean;
}

function VersionEntry({ version, previousContent, reasonLabel, defaultExpanded = false, onRollback, rollingBack = false }: VersionEntryProps) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(defaultExpanded);

  // Compute section-level diff between previous and this version.
  // For the oldest version (no previous), diff against "" so all non-empty
  // sections show as "changed" — gives the user a visual of what was filled.
  const diff = computeVersionDiff(previousContent, version.contentSnapshot);

  // Localize the timestamp for display (avoid showing raw UTC to end users).
  const localizedTime = formatDate(version.createdAt, i18n.language, {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });

  return (
    <div className="border-b border-line last:border-b-0">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full flex items-center gap-3 py-1.5 text-[12px] font-mono text-ink-2 hover:bg-surface-2/50 transition-colors text-left"
        aria-expanded={expanded}
        aria-label={expanded ? t("pages.intent.versionDiff.collapseHint") : t("pages.intent.versionDiff.expandHint")}
        title={version.contentHash}
      >
        <span className="text-ink-3 shrink-0 w-4 inline-block">
          {expanded ? "▾" : "▸"}
        </span>
        <span className="text-ink-3 shrink-0">{localizedTime}</span>
        <span className="px-1.5 py-0.5 rounded-[2px] bg-surface-2 text-ink-3 shrink-0">
          {reasonLabel}
        </span>
        <span className="text-ink-4 text-caption ml-auto shrink-0 hidden sm:inline">
          {expanded ? t("pages.intent.versionDiff.collapseHint") : t("pages.intent.versionDiff.expandHint")}
        </span>
      </button>
      {expanded && (
        <div className="pb-2.5 pl-7 pr-2">
          <div className="flex flex-wrap gap-1.5 mb-2">
            {diff.map((d) => {
              // d.section is one of the 5 section keys from computeVersionDiff's
              // SECTION_KEYS — safe to construct the i18n key dynamically.
              const labelKey = `pages.intent.wizard.stepLabels.${d.section}`;
              return (
                <span
                  key={d.section}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[2px] text-caption font-mono border ${
                    d.changed
                      ? "border-amber/40 text-amber bg-amber/5"
                      : "border-line text-ink-3 bg-surface"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${d.changed ? "bg-amber" : "bg-ink-4"}`}
                    aria-hidden="true"
                  />
                  {t(labelKey)}
                  <span className="text-ink-4 ml-0.5">
                    {d.changed ? t("pages.intent.versionDiff.changed") : t("pages.intent.versionDiff.unchanged")}
                  </span>
                </span>
              );
            })}
          </div>
          {onRollback && (
            <button
              type="button"
              disabled={rollingBack}
              onClick={() => onRollback(version.id)}
              className="mt-1 inline-flex items-center gap-1 rounded-[3px] border border-line bg-surface px-2 py-1 text-caption text-ink-2 hover:border-gov hover:text-gov disabled:opacity-50"
            >
              <RotateCcw size={12} aria-hidden="true" />
              {t("pages.intent.versionHistory.rollback")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── Decision Summary Section (SPEC §22.1.1) ──────────────────────────────────
// Lightweight audit summary derived from IntentDecisionRecord. NOT a dashboard.
// Only aggregate counts per ownerAction + lastDecisionAt are shown.
// SPEC forbids displaying metrics that cannot be traced back to IntentDecisionRecord.

type DecisionSummaryState = "loading" | "loaded" | "error";

// Static mapping from ownerAction enum value to its i18n label key.
// Avoids dynamic string construction so i18n extraction tools can find keys.
const DECISION_COUNT_LABEL_KEYS: ReadonlyArray<{
  action: keyof IntentDecisionSummaryData["counts"];
  labelKey: string;
}> = [
  { action: "confirm_drift", labelKey: "pages.intent.decisions.countConfirmDrift" },
  { action: "revise_intent", labelKey: "pages.intent.decisions.countReviseIntent" },
  { action: "observe", labelKey: "pages.intent.decisions.countObserve" },
  { action: "dismiss", labelKey: "pages.intent.decisions.countDismiss" },
  { action: "promote_to_principle", labelKey: "pages.intent.decisions.countPromoteToPrinciple" },
  { action: "promote_to_rulehost", labelKey: "pages.intent.decisions.countPromoteToRulehost" },
];

function DecisionSummarySection() {
  const { t } = useTranslation();
  const [state, setState] = useState<DecisionSummaryState>("loading");
  const [summary, setSummary] = useState<IntentDecisionSummaryData | null>(null);

  const loadSummary = useCallback(async () => {
    setState("loading");
    const result = await fetchIntentDecisionSummary();
    if (!result.success) {
      // ERR-002: graceful degradation with reason; section collapses to a single line.
      setState("error");
      return;
    }
    setSummary(result.data);
    setState("loaded");
  }, []);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  return (
    <section className="mt-8" aria-labelledby="section-decisions">
      <SectionTitle id="section-decisions">
        {t("pages.intent.decisions.sectionTitle")}
      </SectionTitle>
      <p className="text-ink-3 text-body leading-relaxed mb-3">
        {t("pages.intent.decisions.sectionSubtitle")}
      </p>
      {state === "loading" && (
        <div className="bg-panel border border-line rounded-[6px] p-4 text-ink-3 text-body">
          {t("common.loading")}
        </div>
      )}
      {state === "error" && (
        <div className="bg-panel border border-line rounded-[6px] p-4 text-ink-3 text-body">
          {t("pages.intent.decisions.loadError")}
        </div>
      )}
      {state === "loaded" && summary && (
        <div className="bg-panel border border-line rounded-[6px] p-4">
          {/* Counts per ownerAction — SPEC §22.1.1: zero counts are still rendered (audit clarity). */}
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
            {DECISION_COUNT_LABEL_KEYS.map(({ action, labelKey }) => {
              const count = summary.counts[action];
              return (
                <div key={action} className="flex items-baseline gap-2">
                  <dt className="text-ink-3 text-[12px]">{t(labelKey)}</dt>
                  <dd className="text-ink font-mono text-body">{count}</dd>
                </div>
              );
            })}
          </dl>
          {/* lastDecisionAt — null means "no decisions recorded yet" */}
          <div className="mt-4 pt-3 border-t border-line">
            {summary.lastDecisionAt === null ? (
              <p className="text-ink-4 text-[12px]">{t("pages.intent.decisions.noDecisions")}</p>
            ) : (
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-3">
                  {t("pages.intent.decisions.lastDecisionAtLabel")}
                </span>
                <span className="text-ink-2 text-[12px] font-mono break-all">{summary.lastDecisionAt}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

// ── Main page component ──────────────────────────────────────────────────────

export function IntentPage() {
  const { t } = useTranslation();
  const scope = useReadScope();
  const scopeKey = scope.kind === 'target' ? scope.target.workspaceRef + ':' + scope.target.bindingRevision : scope.kind;
  const [loadedScope, setLoadedScope] = useState('');
  const [data, setData] = useState<IntentSummaryData | null>(null);
  const [pageState, setPageState] = useState<PageState>("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // PRI-477: inline editor state
  const [isEditing, setIsEditing] = useState(false);
  const [editorContent, setEditorContent] = useState("");
  const [editorLoading, setEditorLoading] = useState(false);
  // Bilingual: language selector state
  const [lang, setLang] = useState<'zh-CN' | 'en'>(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('lang') === 'en' ? 'en' : 'zh-CN');
  const pageKey = scopeKey + ':' + lang;
  const pageKeyRef = useRef(pageKey);
  pageKeyRef.current = pageKey;
  const isWritablePage = () => {
    const current = readScopeOf(getConsoleTargetState());
    const currentKey = current.kind === 'target' ? current.target.workspaceRef + ':' + current.target.bindingRevision : current.kind;
    return (current.kind === 'single' || (current.kind === 'target' && current.target.writable && !current.target.conflict))
      && loadedScope === currentKey + ':' + lang && pageKeyRef.current === pageKey;
  };
  // Version history
  const [versions, setVersions] = useState<IntentVersionEntry[]>([]);
  // Phase 2: pending conversational proposals & actions
  const [proposals, setProposals] = useState<IntentProposalItemData[]>([]);
  const [proposalReasons, setProposalReasons] = useState<Record<string, string>>({});
  const [proposalMergeModes, setProposalMergeModes] = useState<Record<string, 'append' | 'replace'>>({});
  const [proposalBusyId, setProposalBusyId] = useState<string | null>(null);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [escalatingKey, setEscalatingKey] = useState<string | null>(null);
  const [evaluationTaskIds, setEvaluationTaskIds] = useState<Record<string, string>>({});
  const [pendingApplyProposal, setPendingApplyProposal] = useState<IntentProposalItemData | null>(null);

  const resolveProposalMergeMode = useCallback((proposal: IntentProposalItemData): 'append' | 'replace' => {
    const explicit = proposalMergeModes[proposal.proposalId];
    if (explicit) return explicit;
    if (
      proposal.conflictsWithExisting
      && (proposal.sectionKey === 'nonNegotiables' || proposal.sectionKey === 'stopEscalation')
    ) {
      return 'append';
    }
    return 'replace';
  }, [proposalMergeModes]);

  // Map raw backend reason codes to localized labels for the version history panel.
  // Unknown reasons fall back to the raw string (observability over silent masking).
  const versionReasonLabel = useCallback((reason: string): string => {
    if (reason === 'init') return t("pages.intent.versionHistory.reasonInit");
    if (reason === 'save') return t("pages.intent.versionHistory.reasonSave");
    return reason;
  }, [t]);

  const loadData = useCallback(async () => {
    if (pageKeyRef.current !== pageKey) return;
    setPageState("loading");
    setLoadedScope('');
    setErrorMsg(null);
    const result = await fetchIntentSummary(lang);
    if (pageKeyRef.current !== pageKey) return;
    if (!result.success) {
      // ERR-002: graceful degradation with reason
      setErrorMsg(result.error ?? t("pages.intent.loadError"));
      setPageState("error");
      return;
    }
    // result.data is already validated by validateIntentSummary in the API layer
    const current = readScopeOf(getConsoleTargetState());
    const currentKey = current.kind === 'target' ? current.target.workspaceRef + ':' + current.target.bindingRevision : current.kind;
    if (currentKey !== scopeKey) return;
    setLoadedScope(scopeKey + ':' + lang);
    setData(result.data);
    setPageState("loaded");
    // Load version history & pending proposals in parallel (best-effort, never blocks page)
    fetchIntentVersions(lang).then(v => {
      if (pageKeyRef.current === pageKey && v.success && v.data?.versions) {
        setVersions(v.data.versions);
      }
    }).catch(() => { /* best-effort */ });
    fetchIntentProposals(lang).then(p => {
      if (pageKeyRef.current === pageKey && p.success && p.data?.proposals) {
        setProposals(p.data.proposals);
      }
    }).catch(() => { /* best-effort */ });
  }, [t, lang, scopeKey, pageKey]);

  const handleDismissProposal = useCallback(async (proposalId: string) => {
    if (!isWritablePage()) return;
    setProposalBusyId(proposalId);
    const res = await dismissIntentProposal(proposalId);
    setProposalBusyId(null);
    if (pageKeyRef.current !== pageKey) return;
    if (!res.success) {
      toast.error(t("pages.intent.proposals.actionFailed"));
      return;
    }
    toast.success(t("pages.intent.proposals.dismissed"));
    setProposals((prev) => prev.filter((p) => p.proposalId !== proposalId));
  }, [t, loadedScope, pageKey, lang]);

  const handleApplyProposal = useCallback(async (proposal: IntentProposalItemData, confirmCooldownOverride = false) => {
    if (!isWritablePage()) return;
    const reason = (proposalReasons[proposal.proposalId] ?? "").trim();
    if (proposal.layer === 'slow_charter' && reason.length === 0) {
      toast.error(t("pages.intent.proposals.reasonRequired"));
      return;
    }
    const mergeMode = resolveProposalMergeMode(proposal);
    setProposalBusyId(proposal.proposalId);
    const res = await applyIntentProposal(proposal.proposalId, {
      lang,
      mergeMode,
      ...(reason.length > 0 ? { reason } : {}),
      ...(data?.contentHash ? { expectedContentHash: data.contentHash } : {}),
      confirmCooldownOverride,
    });
    setProposalBusyId(null);
    if (pageKeyRef.current !== pageKey) return;
    if (!res.success) {
      if (res.reason === 'slow_layer_cooldown_active' && !confirmCooldownOverride) {
        setPendingApplyProposal(proposal);
        return;
      }
      toast.error(t("pages.intent.proposals.actionFailed"));
      return;
    }
    setPendingApplyProposal(null);
    toast.success(t("pages.intent.proposals.applied"));
    void loadData();
  }, [data?.contentHash, lang, loadData, proposalReasons, resolveProposalMergeMode, t, loadedScope, pageKey]);

  const handleRollbackVersion = useCallback(async (versionId: string) => {
    if (!isWritablePage()) return;
    setRollingBackId(versionId);
    const res = await rollbackIntentVersion(versionId, {
      lang,
      ...(data?.contentHash ? { expectedContentHash: data.contentHash } : {}),
    });
    setRollingBackId(null);
    if (pageKeyRef.current !== pageKey) return;
    if (!res.success) {
      toast.error(t("pages.intent.versionHistory.rollbackFailed"));
      return;
    }
    toast.success(t("pages.intent.versionHistory.rollbackSuccess"));
    void loadData();
  }, [data?.contentHash, lang, loadData, t, loadedScope, pageKey]);

  const handleEscalateRulehost = useCallback(async (sectionKey: 'nonNegotiables' | 'stopEscalation', excerpt: string, mode: 'manual' | 'audit' = 'manual') => {
    const actualExcerpt = excerpt.trim();
    const current = readScopeOf(getConsoleTargetState());
    const writable = current.kind === 'single' || (current.kind === 'target' && current.target.writable && !current.target.conflict);
    const currentKey = current.kind === 'target' ? current.target.workspaceRef + ':' + current.target.bindingRevision : current.kind;
    if (!isWritablePage() || !writable || loadedScope !== currentKey + ':' + lang || !actualExcerpt || !data?.contentHash || data?.sectionStates?.[sectionKey] !== "authored") {
      toast.error(t("pages.intent.escalate.emptyExcerpt"));
      return;
    }
    setEscalatingKey(sectionKey);
    const candidate = mode === 'audit' ? data?.rulehostEscalationCandidates?.find((c) => c.sectionKey === sectionKey) : undefined;
    if (mode === 'audit' && !candidate) { setEscalatingKey(null); return; }
    const res = await escalateIntentToRulehost({
      sectionKey,
      lang,
      excerpt: actualExcerpt,
      mode, expectedContentHash: data.contentHash,
      ...(candidate?.driftedVerdictIds ? { driftedVerdictIds: candidate.driftedVerdictIds } : {}),
    });
    setEscalatingKey(null);
    if (pageKeyRef.current !== pageKey) return;
    if (!res.success) {
      toast.error(
        res.reason === 'code_rule_capability_disabled'
          ? t("pages.intent.escalate.capabilityDisabled")
          : t("pages.intent.escalate.failed"),
      );
      return;
    }
    if (res.data.taskId) {
      const { taskId } = res.data;
      setEvaluationTaskIds(previous => ({ ...previous, [sectionKey]: taskId }));
    }
    toast.success(
      res.data.enqueued
        ? t("pages.intent.escalate.enqueued")
        : res.data.reason === 'legacy_escalation_requires_review' ? (lang === 'en' ? 'Existing assessment has unknown language; inspect it before starting another.' : '旧评估未明确语言，请先查看原任务。') : res.data.reason === 'terminal' || res.data.reason === 'failed' ? (lang === 'en' ? 'Existing evaluation ended; open its result.' : '已有评估已结束，请查看原结果。') : t("pages.intent.escalate.alreadyEnqueued"),
    );
    void loadData();
  }, [data?.rulehostEscalationCandidates, data?.sectionStates, data?.contentHash, loadedScope, lang, loadData, t, pageKey]);

  useEffect(() => { setEvaluationTaskIds({}); }, [lang, scopeKey, data?.contentHash]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // P0 fix: when language changes, reset editor state and stale versions.
  // Without this, switching language while editing would keep the editor open
  // with the old language's content — and saving would write that content
  // into the NEW language's file (data corruption).
  // Also clears stale versions so the panel doesn't show the old language's
  // history while the new language's fetch is in flight or has failed.
  useEffect(() => {
    setIsEditing(false);
    setEditorContent("");
    setVersions([]);
    setProposals([]);
    setPendingApplyProposal(null);
  }, [lang, scopeKey]);

  // PRI-477: Called when user clicks "Edit" — fetch raw content and open editor
  const handleStartEdit = useCallback(async () => {
    if (!isWritablePage()) return;
    setEditorLoading(true);
    const result = await fetchIntentContent(lang);
    setEditorLoading(false);
    if (pageKeyRef.current !== pageKey) return;
    if (!result.success) {
      toast.error(t("pages.intent.loadError"));
      return;
    }
    setEditorContent(result.data.content);
    setIsEditing(true);
  }, [t, lang, loadedScope, pageKey]);

  // PRI-477: Called when template is created — refresh summary; optionally
  // open the editor immediately so the user can start filling.
  //
  // PR-1083 review (CodeRabbit A5): `openEditor` lets CreateIntentButton
  // distinguish "Start filling" (open editor) from "Skip" (just refresh the
  // summary so NotFoundBanner re-renders to the sections view — otherwise the
  // user would see a stale "file not found" banner even though INTENT.md now
  // exists on disk).
  const handleCreated = useCallback(async (openEditor: boolean) => {
    await loadData();
    if (pageKeyRef.current !== pageKey || !openEditor) return;
    setEditorLoading(true);
    const result = await fetchIntentContent(lang);
    setEditorLoading(false);
    if (pageKeyRef.current === pageKey && result.success) {
      setEditorContent(result.data.content);
      setIsEditing(true);
    }
  }, [loadData, lang, pageKey]);

  // PRI-477: Called after successful save — close editor and refresh summary
  const handleSaved = useCallback(() => {
    if (pageKeyRef.current !== pageKey) return;
    setIsEditing(false);
    void loadData();
  }, [loadData, pageKey]);

  // PRI-477: Called when user cancels editing
  const handleCancelEdit = useCallback(() => {
    setIsEditing(false);
  }, []);

  // ── Loading state ────────────────────────────────────────────────────────
  if (pageState === "loading" || pageState === "loaded" && loadedScope !== pageKey) {
    return (
      <PageShell>
        <PageLoading cardCount={3} label={t("common.loading")} />
      </PageShell>
    );
  }

  // ── Error state (ERR-002: degradation with reason) ───────────────────────
  if (pageState === "error") {
    return (
      <PageShell>
        <div className="font-mono text-[12px] tracking-[0.14em] text-ink-3 uppercase mb-3">
          {t("pages.intent.eyebrow")}
        </div>
        <h1 className="text-display font-semibold tracking-tight text-ink mb-2">
          {t("pages.intent.title")}
        </h1>
        <div className="mt-6">
          <StatePanel
            kind="unreachable"
            title={t("pages.intent.loadError")}
            body={describeApiError(errorMsg).text}
            technical={describeApiError(errorMsg).technical ?? undefined}
            action={{ label: t("common.retry"), onClick: () => { void loadData(); } }}
            testId="intent-error-state"
          />
        </div>
      </PageShell>
    );
  }

  // ── Loaded state ─────────────────────────────────────────────────────────
  const summary = data;
  const reviewKey = summary?.ok && summary.path && summary.contentHash
    && summary.sectionStates?.desiredOutcome === "authored"
    ? `pd.intent.review:${lang}:${summary.path}:${summary.contentHash}`
    : null;

  return (
    <PageShell width="wide">
      <div>
        <div className="mb-3 flex flex-wrap items-baseline gap-3">
          <h1 className="text-display font-semibold tracking-tight text-ink">
            {t("pages.intent.title")}
          </h1>
          {/* Bilingual language selector
              Disabled while editing to prevent silent loss of unsaved changes.
              The P0 useEffect on [lang] resets editor state on lang change —
              without disabling, switching lang mid-edit would discard the
              user's draft with no confirmation. */}
          <select
            value={lang}
            data-testid="intent-lang-select"
            onChange={(e) => setLang(e.target.value as 'zh-CN' | 'en')}
            disabled={isEditing || editorLoading}
            className="ml-auto border border-line bg-surface text-ink-2 rounded-[3px] px-2 py-1 text-[12px] font-mono focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label={t("pages.intent.langSelector.ariaLabel")}
            title={isEditing || editorLoading ? t("pages.intent.langSelector.disabledWhileEditing") : undefined}
          >
            <option value="zh-CN">中文</option>
            <option value="en">English</option>
          </select>
        </div>
        <p className="text-ink-3 text-[14px] max-w-[760px] leading-relaxed mb-7">
          {t("pages.intent.subtitle")}
        </p>

        {/* PRI-1235 / SPEC §11.3: five-state status hero — strict priority
            Error → Missing → TemplateOnly/Incomplete/Configured. */}
        {summary && (summary.found || summary.reason !== "not_found")
          && <IntentStatusHero summary={summary} />}

        {/* SPEC-PD-INTENT-ACTIVATION-V2-001 §4.6: workspace-scoped 7-day telemetry strip */}
        {summary && <IntentTelemetryBar summary={summary} />}

        {/* File not found — PRI-477: add Create button + onboarding */}
        {isWritablePage() && summary && !summary.found && summary.reason === "not_found" && (
          <NotFoundBanner onCreated={handleCreated} lang={lang} />
        )}

        {/* Oversized */}
        {summary && summary.found && summary.reason === "oversized" && (
          <OversizedBanner />
        )}

        {/* Valid — show sections OR inline editor (PRI-477) */}
        {summary && summary.ok && summary.sections && (
          <>
            {/* PRI-477: Inline editor — shown when user clicks "Edit" */}
            {isEditing && isWritablePage() && (
              <section aria-labelledby="section-editor" className="mb-8">
                {/* N2 (PR-1083 review): outer SectionTitle removed — IntentEditor
                    already renders its own `<h3 id="section-editor">` carrying the
                    title. Having two visible "Edit INTENT.md" titles was confusing. */}
                <IntentEditor
                  initialContent={editorContent}
                  expectedContentHash={summary.contentHash}
                  slowLayerCooldown={summary.slowLayerCooldown}
                  onSaved={handleSaved}
                  onCancel={handleCancelEdit}
                  lang={lang}
                />
              </section>
            )}

            {/* Read-only sections — shown when NOT editing */}
            {!isEditing && (
              <>
                <section aria-labelledby="section-content">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                    <h2 id="section-content" className="text-subtitle font-semibold text-ink">
                      {t("pages.intent.currentPlan")}
                    </h2>
                    {isWritablePage() && <EditButton onClick={handleStartEdit} loading={editorLoading} />}
                  </div>
                  <div className={reviewKey ? "grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]" : undefined}>
                    <div className="min-w-0 space-y-4">
                      {/* Primary 3 cards (expanded by default) */}
                      <div data-testid="intent-plan" className="min-w-0 divide-y divide-line rounded-lg border border-line bg-panel">
                        {([
                          ['currentStrategicFocus', summary.sections.currentStrategicFocus, Focus],
                          ['nonNegotiables', summary.sections.nonNegotiables, Shield],
                          ['stopEscalation', summary.sections.stopEscalation, OctagonPause],
                        ] as const).map(([key, content, Icon]) => {
                          const canEscalate = key === 'nonNegotiables' || key === 'stopEscalation';
                          const hasCandidate = canEscalate && (summary.rulehostEscalationCandidates?.some((c) => c.sectionKey === key) ?? false);
                          return (
                            <div key={key} className={`grid grid-cols-[2rem_minmax(0,1fr)] gap-3 px-5 py-5 md:px-7 ${key === "currentStrategicFocus" ? "rounded-t-lg bg-gov/5" : ""}`}>
                              <span className="flex size-8 items-center justify-center rounded-md bg-gov/10 text-gov" aria-hidden="true">
                                <Icon size={18} strokeWidth={1.75} />
                              </span>
                              <div className="min-w-0 [overflow-wrap:anywhere]">
                                <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-x-2">
                                    <h3 className="text-body font-semibold text-ink">{t(`pages.intent.sections.${key}`)}</h3>
                                    {summary.sectionStates?.[key] !== "authored" && <SectionStateChip state={summary.sectionStates?.[key]} />}
                                  </div>
                                  {canEscalate && (
                                    <div className="flex flex-wrap gap-2">
                                    {hasCandidate && <button type="button" data-testid={`intent-audit-escalate-${key}`} disabled={!isWritablePage() || escalatingKey === key} className="rounded border border-amber/60 bg-amber/10 px-2 py-1 text-caption text-amber" onClick={() => { void handleEscalateRulehost(key, content ?? '', 'audit'); }}>{lang === 'en' ? 'Assess audit evidence' : '根据审计记录评估'}</button>}
                                    <button
                                      type="button"
                                      data-testid={`intent-escalate-${key}`}
                                      disabled={!isWritablePage() || escalatingKey === key || !content?.trim() || summary.sectionStates?.[key] !== "authored"}
                                      title={t("pages.intent.escalate.hint")}
                                      onClick={() => { void handleEscalateRulehost(key, content ?? ''); }}
                                      className={`rounded-[3px] border px-2 py-1 text-caption transition-colors disabled:opacity-50 ${
                                        hasCandidate
                                          ? 'border-amber/60 bg-amber/10 text-amber font-medium'
                                          : 'border-line bg-surface text-ink-2 hover:border-gov hover:text-gov'
                                      }`}
                                    >
                                      {t("pages.intent.escalate.button")}
                                    </button>
                                    </div>
                                  )}
                                </div>
                                {content !== undefined && content.trim() !== '' && (
                                  <p className={`mt-1 whitespace-pre-wrap leading-relaxed text-ink-2 ${key === "currentStrategicFocus" ? "text-reading" : "text-body"}`}>{content}</p>
                                )}
                                {evaluationTaskIds[key] && (
                                  <Link to={`/pain?taskId=${encodeURIComponent(evaluationTaskIds[key])}`}
                                    data-testid={`intent-evaluation-result-${key}`}
                                    className="mt-2 inline-block text-caption text-gov underline underline-offset-4">
                                    {t("pages.intent.escalate.viewResult")}
                                  </Link>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {/* Optional background (collapsed by default) */}
                      <details className="rounded-lg border border-line bg-panel px-5 py-3" data-testid="intent-background-sections">
                        <summary className="cursor-pointer text-body font-medium text-ink-2">
                          {t("pages.intent.editor.optionalBackground")}
                        </summary>
                        <div className="mt-3 divide-y divide-line">
                          {([
                            ['why', summary.sections.why, Lightbulb],
                            ['desiredOutcome', summary.sections.desiredOutcome, Target],
                          ] as const).map(([key, content, Icon]) => (
                            <div key={key} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-3 py-4">
                              <span className="flex size-8 items-center justify-center rounded-md bg-gov/10 text-gov" aria-hidden="true">
                                <Icon size={18} strokeWidth={1.75} />
                              </span>
                              <div className="min-w-0 [overflow-wrap:anywhere]">
                                <div className="flex min-h-8 flex-wrap items-center gap-x-2">
                                  <h3 className="text-body font-semibold text-ink">{t(`pages.intent.sections.${key}`)}</h3>
                                  {summary.sectionStates?.[key] !== "authored" && <SectionStateChip state={summary.sectionStates?.[key]} />}
                                </div>
                                {content !== undefined && content.trim() !== '' && (
                                  <p className="mt-1 whitespace-pre-wrap text-body leading-relaxed text-ink-2">{content}</p>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </details>

                      {/* Pending conversational proposals with conflict contrast cards */}
                      {proposals.length > 0 && (
                        <section className="space-y-3" data-testid="intent-proposals-list">
                          <h3 className="text-body font-semibold text-ink">
                            {t("pages.intent.proposals.title", { count: proposals.length })}
                          </h3>
                          {proposals.map((proposal) => {
                            const mergeMode = resolveProposalMergeMode(proposal);
                            return (
                            <div key={proposal.proposalId} className="rounded-[6px] border border-line bg-panel p-4 space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-caption font-mono text-ink-3">
                                <span>{t(`pages.intent.sections.${proposal.sectionKey}`)}</span>
                                <div className="flex items-center gap-2">
                                  {proposal.conflictsWithExisting && (
                                    <span className="rounded-[2px] border border-gov/40 bg-gov/5 px-1.5 py-0.5 text-gov">
                                      {mergeMode === 'append'
                                        ? t("pages.intent.proposals.modeBadgeAppend")
                                        : t("pages.intent.proposals.modeBadgeReplace")}
                                    </span>
                                  )}
                                  <span>
                                    {proposal.layer === 'slow_charter'
                                      ? t("pages.intent.proposals.layerSlow")
                                      : t("pages.intent.proposals.layerFast")}
                                  </span>
                                </div>
                              </div>
                              {proposal.conflictsWithExisting && proposal.existingExcerpt && (
                                <div className="space-y-2">
                                  <div className="grid gap-2 md:grid-cols-2 text-body">
                                    <div className="rounded-[4px] border border-line bg-surface p-2.5">
                                      <p className="text-caption font-mono text-ink-3 mb-1">{t("pages.intent.proposals.existingLabel")}</p>
                                      <p className="whitespace-pre-wrap text-ink-2">{proposal.existingExcerpt}</p>
                                    </div>
                                    <div className="rounded-[4px] border border-gov/40 bg-gov/5 p-2.5">
                                      <p className="text-caption font-mono text-gov mb-1">{t("pages.intent.proposals.proposedLabel")}</p>
                                      <p className="whitespace-pre-wrap text-ink">{proposal.proposedText}</p>
                                    </div>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-3 text-caption text-ink-2">
                                    <span className="font-mono text-ink-3">{t("pages.intent.proposals.mergeModeLabel")}</span>
                                    <label className="inline-flex items-center gap-1 cursor-pointer">
                                      <input
                                        type="radio"
                                        name={`merge-mode-${proposal.proposalId}`}
                                        checked={mergeMode === 'append'}
                                        onChange={() => setProposalMergeModes((prev) => ({ ...prev, [proposal.proposalId]: 'append' }))}
                                      />
                                      <span>{t("pages.intent.proposals.mergeAppend")}</span>
                                    </label>
                                    <label className="inline-flex items-center gap-1 cursor-pointer">
                                      <input
                                        type="radio"
                                        name={`merge-mode-${proposal.proposalId}`}
                                        checked={mergeMode === 'replace'}
                                        onChange={() => setProposalMergeModes((prev) => ({ ...prev, [proposal.proposalId]: 'replace' }))}
                                      />
                                      <span>{t("pages.intent.proposals.mergeReplace")}</span>
                                    </label>
                                  </div>
                                </div>
                              )}
                              {(!proposal.conflictsWithExisting || !proposal.existingExcerpt) && (
                                <p className="whitespace-pre-wrap rounded-[4px] border border-line bg-surface p-2.5 text-body text-ink">
                                  {proposal.proposedText}
                                </p>
                              )}
                              {proposal.layer === 'slow_charter' && (
                                <input
                                  type="text"
                                  value={proposalReasons[proposal.proposalId] ?? ''}
                                  onChange={(e) => setProposalReasons((prev) => ({ ...prev, [proposal.proposalId]: e.target.value }))}
                                  placeholder={t("pages.intent.proposals.reasonPlaceholder")}
                                  className="w-full rounded-[4px] border border-line bg-surface px-3 py-1.5 text-body text-ink"
                                />
                              )}
                              <div className="flex flex-wrap items-center justify-end gap-2">
                                <button
                                  type="button"
                                  disabled={proposalBusyId === proposal.proposalId}
                                  onClick={() => { void handleDismissProposal(proposal.proposalId); }}
                                  className="rounded-[4px] border border-line bg-surface px-3 py-1.5 text-caption text-ink-2 hover:border-line-2 disabled:opacity-50"
                                >
                                  {t("pages.intent.proposals.dismissOneOff")}
                                </button>
                                <button
                                  type="button"
                                  disabled={proposalBusyId === proposal.proposalId}
                                  onClick={() => { void handleApplyProposal(proposal); }}
                                  className="rounded-[4px] bg-gov px-3 py-1.5 text-caption font-medium text-paper hover:bg-gov-dark disabled:opacity-50"
                                >
                                  {mergeMode === 'append' && proposal.conflictsWithExisting
                                    ? t("pages.intent.proposals.applyAppend")
                                    : t("pages.intent.proposals.applyUpdate")}
                                </button>
                              </div>
                            </div>
                            );
                          })}
                        </section>
                      )}
                    </div>
                    {reviewKey && <IntentReview key={reviewKey} storageKey={reviewKey} />}
                  </div>
                </section>

                {/* Health warnings */}
                {summary.warnings.length > 0 && <section className="mt-8" aria-labelledby="section-warnings">
                  <SectionTitle id="section-warnings">
                    {t("pages.intent.warnings.title")}
                  </SectionTitle>
                  <ul className="space-y-2">
                    {summary.warnings.map((warning, index) => <WarningItem key={index} warning={warning} />)}
                  </ul>
                </section>}
                <details className="mt-6 border-t border-line pt-4" data-testid="intent-file-details">
                  <summary className="cursor-pointer text-body text-gov">{t("pages.intent.settingsAndSource")}</summary>
                  <UsageCard />
                  <div className="mt-4 space-y-2">
                    {summary.contentHash && <MetaRow label={t("pages.intent.meta.contentHash")} value={summary.contentHash} />}
                    {summary.lastEditedAt && <MetaRow label={t("pages.intent.meta.lastEditedAt")} value={summary.lastEditedAt} />}
                    {summary.path && <EditEntry filePath={summary.path} />}
                  </div>
                </details>
              </>
            )}
          </>
        )}

        {/* Other error (read_error / parse_error) */}
        {summary && !summary.ok && summary.reason && summary.reason !== "not_found" && summary.reason !== "oversized" && (
          <div className="bg-panel border border-red-200 rounded-[6px] p-5">
            <h2 className="text-ink text-reading font-semibold mb-2">
              {t("pages.intent.loadError")}
            </h2>
            <p className="text-ink-3 text-body leading-relaxed mb-3 font-mono">
              {summary.reason}
            </p>
            {summary.nextAction && (
              <p className="text-ink-2 text-body leading-relaxed">
                {summary.nextAction}
              </p>
            )}
          </div>
        )}

        {/* SPEC-PD-INTENT-ACTIVATION-V2-001 §4.6: collapsed-by-default exact prompt preview */}
        {summary && !isEditing && <IntentInjectionPreviewPanel summary={summary} />}

        {/* Decision Summary — SPEC §22.1.1: bottom section.
            Decisions are persisted independently of INTENT.md state, so this
            section appears regardless of whether INTENT.md was found/OK. */}
        {summary && !isEditing && (
          <details className="mt-6 border-t border-line pt-4" data-testid="intent-history-settings">
            <summary className="cursor-pointer text-body text-gov">{t("pages.intent.historyAndSettings")}</summary>
            <DecisionSummarySection />
          </details>
        )}

        {/* Version History — shows saved INTENT.md versions from SQLite.
            Each entry is expandable to show section-level diff (Task 5). */}
        {versions.length > 0 && (
          <details className="border border-line rounded-[3px] mt-6">
            <summary className="cursor-pointer px-4 py-2 text-body font-medium text-ink-2 select-none">
              {t("pages.intent.versionHistory.title")} ({versions.length})
            </summary>
            <div className="px-4 py-2 border-t border-line">
              {versions.map((v, idx) => {
                // versions are sorted newest-first; previous = idx + 1.
                // For the oldest version (no previous), diff against "" so
                // all filled sections show as "changed".
                const previousContent = versions[idx + 1]?.contentSnapshot ?? "";
                return (
                  <VersionEntry
                    key={v.id}
                    version={v}
                    previousContent={previousContent}
                    reasonLabel={versionReasonLabel(v.reason)}
                    defaultExpanded={idx === 0}
                    onRollback={(id) => { void handleRollbackVersion(id); }}
                    rollingBack={rollingBackId === v.id}
                  />
                );
              })}
            </div>
          </details>
        )}
        {/* Slow-layer cooldown confirmation modal for applying proposals */}
        {pendingApplyProposal && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 backdrop-blur-sm"
            role="alertdialog"
            aria-modal="true"
            data-testid="intent-proposal-cooldown-modal"
            onClick={() => setPendingApplyProposal(null)}
          >
            <div
              className="bg-surface border border-line rounded-[8px] p-5 max-w-[440px] w-full mx-4"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="text-ink text-[14px] leading-relaxed mb-2">
                {t("pages.intent.cooldown.confirm", { daysAgo: data?.slowLayerCooldown?.daysAgo ?? 0 })}
              </p>
              {(data?.slowLayerCooldown?.changedSections?.length ?? 0) > 0 && (
                <p className="text-ink-2 text-[12px] leading-relaxed mb-2" data-testid="intent-proposal-cooldown-sections">
                  {t("pages.intent.cooldown.changedSections", {
                    sections: (data?.slowLayerCooldown?.changedSections ?? [])
                      .map((key) => t(`pages.intent.sections.${key}`))
                      .join(lang === 'zh-CN' ? '、' : ', '),
                  })}
                </p>
              )}
              {data?.slowLayerCooldown?.externalDiskDrift && (
                <p className="text-amber text-[12px] leading-relaxed mb-3" data-testid="intent-proposal-cooldown-disk-drift">
                  {t("pages.intent.cooldown.externalDiskDrift")}
                </p>
              )}
              <div className="flex items-center justify-end gap-2 mt-3">
                <button
                  type="button"
                  onClick={() => setPendingApplyProposal(null)}
                  className="border border-line bg-surface text-ink-2 rounded-[4px] px-3 py-1.5 text-[12px] hover:border-line-2 transition-colors"
                >
                  {t("pages.intent.cooldown.cancel")}
                </button>
                <button
                  type="button"
                  data-testid="intent-proposal-cooldown-confirm"
                  onClick={() => { void handleApplyProposal(pendingApplyProposal, true); }}
                  className="bg-gov text-paper rounded-[4px] px-3 py-1.5 text-[12px] hover:bg-gov-dark transition-colors"
                >
                  {t("pages.intent.cooldown.proceed")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </PageShell>
  );
}