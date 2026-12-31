/**
 * PainPage — Behavior Evidence page showing real evidence/pain/diagnosis chain states.
 *
 * PRI-331: Replaces the old approach of deriving evidence from principle metrics
 * with a direct read model from pain_events, tasks, candidates, and ledger.
 *
 * Privacy boundary (G.2 / F.3 / F.5):
 * - No raw prompt, chat, trajectory, token, full absolute path, or stack trace
 * - All summaries are already sanitized by the backend EvidenceChainConsoleModel
 * - Degraded paths show reason + nextAction, never silent fallback (ERR-002)
 */
import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { PageShell } from '../../components/layout/page-shell.js';
import { PageLoading } from '../../components/layout/page-loading.js';
import { FreshnessStamp } from '../../components/layout/freshness-stamp.js';
import { Badge } from '../../components/ui/badge.js';
import { StatePanel } from '../../components/ui/state-panel.js';
import { humanizeRuntimeText, describeApiError } from '../../utils/technical-detail.js';
import { Button } from '../../components/ui/button.js';
import { fetchEvidenceChain, fetchAssistantTurn, recordIntentDecision, listIntentDecisionsByPainId, listIntentDecisionsByTaskId, dispatchFollowUp } from '../../api.js';
import type { EvidenceChainRecordData, EvidenceChainStateData, EvidenceChainData, IntentDecisionRecordData, FollowUpResponseData } from '../../api.js';
import type { IntentTensionData, CorrectionEvidenceData, AssistantTurnData } from '../../utils/validators.js';
import { validateEvidenceChain } from '../../utils/validators.js';
import { validateEvidenceChainRecord } from '../../utils/validators/evidence-chain.js';
import type { ItemSource, MergedSource } from '../../utils/console-target.js';
import { useConsoleTargetState } from '../../utils/console-target-store.js';
import { readScoped, useReadScopeKey, type ScopedReadResult } from '../../utils/scope-read.js';
import { ReadScopeNotice } from '../../components/scope/read-scope-notice.js';
import { SourceChip } from '../../components/scope/source-chip.js';
import { formatDate } from '../../utils/format-date.js';
import i18n from '../../i18n/index.js';
import { buildCardLayers, buildDebugIdSummary, isLayer2EffectivelyEmpty, shouldRenderIntentTensionPanel, shouldRenderFollowUpActions, buildIntentDecisionPayload, resolveProvenanceBadge, resolveSourceDisplayLabel, type IntentDecisionContext } from './pain-card-helpers.js';
import { enumLabel } from '../../utils/enum-labels.js';
import { PainInboxTab } from './PainInboxTab.js';

// utils/format.js was retired into the defensive single-owner formatter
// (format-date.ts) — same datetime components, invalid dates now render the
// raw string instead of Intl throwing.
const DATETIME_FORMAT_OPTS: Intl.DateTimeFormatOptions = {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
};
function formatDateTime(iso: string): string {
  return formatDate(iso, i18n.language, DATETIME_FORMAT_OPTS);
}

// ── State grouping ─────────────────────────────────────────────────────────────

type StateGroup = 'active_chain' | 'evidence_only' | 'failed';

function groupForState(state: EvidenceChainStateData): StateGroup {
  switch (state) {
    case 'evidence-only':
      return 'evidence_only';
    case 'recorded-only':
    case 'diagnosis-queued':
    case 'diagnosis-running':
    case 'diagnosis-succeeded':
    case 'candidate-generated':
    case 'internalization-missing':
    case 'internalization-pending':
    case 'internalization-running':
    case 'internalization-succeeded':
    case 'owner-reviewable':
      return 'active_chain';
    case 'diagnosis-failed':
    case 'diagnosis-retry-wait':
    case 'internalization-failed':
      return 'failed';
    case 'malformed':
    case 'degraded':
    default:
      return 'evidence_only';
  }
}

const GROUP_ORDER: StateGroup[] = ['active_chain', 'failed', 'evidence_only'];

// ── Page state ─────────────────────────────────────────────────────────────────

type PageState =
  | { status: 'loading' }
  | { status: 'loaded'; data: EvidenceChainData }
  | { status: 'error'; message: string };

/**
 * The one chain the page shows: every record stamped with the workspace it is
 * a record of (so the card, and each request made from it, names that
 * workspace), and each workspace's own degradation named rather than merged away.
 */
function mergeChain(read: ScopedReadResult<EvidenceChainData, EvidenceChainRecordData>): EvidenceChainData {
  const records = read.rows.map(({ row, source }) => (source === null ? row : { ...row, workspace: source }));
  const reasons = read.answered.flatMap((answer): string[] => {
    const reason = answer.data.degradedReason?.trim();
    return reason ? [answer.source === null ? reason : `${answer.source.workspaceName}: ${reason}`] : [];
  });
  return {
    records,
    generatedAt: read.asOf ?? new Date().toISOString(),
    ...(reasons.length > 0 ? { degradedReason: reasons.join('; ') } : {}),
  };
}

export function PainPage() {
  return <PainPageContent key={useReadScopeKey(true)} />;
}

function PainPageContent() {
  const { t } = useTranslation();
  const [state, setState] = useState<PageState>({ status: 'loading' });
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [artwork] = useState(() => Math.floor(Math.random() * 4) + 1);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [searchParams] = useSearchParams();
  const focusedTaskId = searchParams.get('taskId')?.trim();
  const [activeTab, setActiveTab] = useState<'inbox' | 'evidence'>(focusedTaskId ? 'evidence' : 'inbox');
  // What the evidence read could not see across the scope (all-hosts scope only).
  const [unread, setUnread] = useState<{ failed: readonly MergedSource<unknown>[]; read: { ok: number; total: number } | null } | null>(null);
  const { catalog } = useConsoleTargetState();

  const loadData = useCallback(async () => {
    setState({ status: 'loading' });
    // Across the scope in the all-hosts scope — every record stamped with the
    // workspace it is a record of — else the one workspace's own answer.
    const read = await readScoped<EvidenceChainData, EvidenceChainRecordData>(
      '/api/evidence-chain', validateEvidenceChain,
      { list: { field: 'records', validateItem: validateEvidenceChainRecord }, one: fetchEvidenceChain },
    );

    if (read.failure !== null) {
      setState({ status: 'error', message: read.failure.message });
      return;
    }

    setLoadedAt(new Date());
    setUnread(read.failed.length === 0 ? null : { failed: read.failed, read: read.read });
    setState({ status: 'loaded', data: mergeChain(read) });
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const focusedData = state.status === 'loaded' && focusedTaskId
    ? { ...state.data, records: state.data.records.filter(record =>
      record.linkedTaskId === focusedTaskId || record.runtimeTaskId === focusedTaskId) }
    : state.status === 'loaded' ? state.data : undefined;

  return (
    <PageShell width="table">
      {/* Page header */}
      <header className="evidence-artwork-header mb-8">
        <div
          className="evidence-artwork"
          aria-hidden="true"
          style={{ backgroundImage: `url("/assets/evidence-art-${artwork}.webp")` }}
        />
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-3">
            <div className="font-mono text-eyebrow uppercase tracking-[0.14em] text-ink-3">
              {t('pages.pain.eyebrow')}
            </div>
            <FreshnessStamp at={loadedAt} />
          </div>
          <h1 className="text-display font-semibold tracking-tight text-ink mt-3 mb-2">
            {t('pages.pain.title')}
          </h1>
          <p className="text-ink-3 text-sm leading-relaxed max-w-[712px]">
            {t('pages.pain.description')}
          </p>
        </div>
      </header>

      {/* Honest boundary statement (F.5) */}
      <div className="mb-6 p-3 bg-panel border border-line rounded-[var(--radius-md)] text-ink-3 text-body leading-relaxed">
        {t('pages.pain.honestyNote')}
      </div>

      {/* What could not be read across the scope, before anything counted over it. */}
      {unread !== null && (
        <div className="mb-4">
          <ReadScopeNotice failed={unread.failed} read={unread.read} onRetry={() => { void loadData(); }} catalog={catalog} />
        </div>
      )}

      {/* R2-4 / R3 Tab Switcher: Default leading Pain Inbox tab */}
      <div className="mb-4 flex items-center gap-2 border-b border-line pb-2" role="tablist">
        <Button
          type="button"
          size="sm"
          role="tab"
          data-testid="pain-tab-inbox"
          aria-selected={activeTab === 'inbox'}
          variant={activeTab === 'inbox' ? 'default' : 'ghost'}
          onClick={() => setActiveTab('inbox')}
        >
          {t('pages.painInbox.tabTitle')}
        </Button>
        <Button
          type="button"
          size="sm"
          role="tab"
          data-testid="pain-tab-evidence"
          aria-selected={activeTab === 'evidence'}
          variant={activeTab === 'evidence' ? 'default' : 'ghost'}
          onClick={() => setActiveTab('evidence')}
        >
          {t('pages.painInbox.evidenceTabTitle')}
        </Button>
      </div>

      {activeTab === 'inbox' ? (
        <PainInboxTab onViewEvidence={() => { setActiveTab('evidence'); void loadData(); }} />
      ) : (
      <>
      {/* Content area */}
      {state.status === 'loading' && (
        <PageLoading cardCount={4} label={t('common.loading')} />
      )}

      {state.status === 'error' && (
        <div className="py-8">
          <StatePanel
            kind="unreachable"
            title={t('pages.pain.loadError')}
            body={describeApiError(state.message).text}
            technical={describeApiError(state.message).technical ?? undefined}
            action={{ label: t('common.retry'), onClick: loadData }}
            testId="pain-error-state"
          />
        </div>
      )}

      {state.status === 'loaded' && focusedData && (
        <div>
          {focusedTaskId && (
            <div data-testid="pain-focused-evaluation" className="mb-4 space-y-2 text-body text-ink-2">
              <p>{t('pages.intent.escalate.hint')}</p>
              {focusedData.records.length === 0
                ? <p>{t('pages.intent.escalate.resultUnavailable')}</p>
                : !focusedData.records.some(record => record.hardRuleAssessment) && <p>{t('pages.intent.escalate.resultPending')}</p>}
              <Link to="/pain" className="text-caption text-gov underline">{t('pages.intent.escalate.allEvidence')}</Link>
            </div>
          )}
          <LoadedContent
            data={focusedData}
            expandedIds={expandedIds}
            onToggle={toggleExpanded}
            onRefresh={loadData}
            t={t}
          />
        </div>
      )}
      </>
      )}
    </PageShell>
  );
}

// ── Loaded content ─────────────────────────────────────────────────────────────

interface LoadedContentProps {
  data: EvidenceChainData;
  expandedIds: Set<string>;
  onToggle: (id: string) => void;
  onRefresh: () => void;
  t: (key: string) => string;
}

function LoadedContent({ data, expandedIds, onToggle, onRefresh, t }: LoadedContentProps) {
  const [reviewQueueExpanded, setReviewQueueExpanded] = useState(false);
  // Show degraded banner if data sources are partially unavailable
  const hasDegraded = !!data.degradedReason;

  // Group records by state category
  const grouped = new Map<StateGroup, EvidenceChainRecordData[]>();
  for (const record of data.records) {
    const group = groupForState(record.state);
    const existing = grouped.get(group) ?? [];
    existing.push(record);
    grouped.set(group, existing);
  }

  const hasRecords = data.records.length > 0;

  const degraded = data.degradedReason ? humanizeRuntimeText(data.degradedReason) : null;
  const nextAction = data.nextAction ? humanizeRuntimeText(data.nextAction) : null;

  return (
    <>
      {/* 1D 三态统一 (F-37/B-4): partially-unreadable data is a "degraded" state,
          not an error. The reason and the next step go through the runtime-text
          translator so the Owner never reads an English database message. */}
      {hasDegraded && degraded && (
        <div className="mb-4">
          <StatePanel
            kind="degraded"
            title={degraded.text}
            body={nextAction?.text}
            technical={degraded.technical ?? nextAction?.technical ?? undefined}
            testId="pain-degraded-banner"
          />
        </div>
      )}

      {/* Note when no records but sources are available */}
      {!hasRecords && data.note && (
        <div className="mb-4 p-3 bg-panel border border-line rounded-[var(--radius-md)] text-ink-3 text-body">
          {data.note}
        </div>
      )}

      {/* Empty state */}
      {!hasRecords && !hasDegraded && <EmptyState t={t} />}

      {/* Records grouped by state category */}
      {hasRecords && (
        <div className="space-y-8">
          {GROUP_ORDER.map((group) => {
            const records = grouped.get(group);
            if (!records || records.length === 0) return null;

            // For active_chain group, fold owner-reviewable records into a count
            // row when there are 2+ — they are already in the governance queue
            // and repeating each as a full card here is noise. Single record
            // stays expanded. Click the fold row to expand in-place.
            if (group === 'active_chain') {
              const inReview = records.filter((r) => r.state === 'owner-reviewable');
              const others = records.filter((r) => r.state !== 'owner-reviewable');
              const foldReviewQueue = inReview.length >= 2;
              const reviewQueueLabel = t('pages.pain.inReviewQueueCount').replace('{{count}}', String(inReview.length));

              return (
                <div key={group}>
                  <div className="font-mono text-eyebrow uppercase tracking-[0.12em] text-ink-4 mb-3">
                    {t(`pages.pain.group_${group}`)} ({records.length})
                  </div>
                  <div className="space-y-4">
                    {others.map((record) => (
                      <EvidenceChainCard
                        key={record.id}
                        record={record}
                        expanded={expandedIds.has(record.id)}
                        onToggle={() => onToggle(record.id)}
                        t={t}
                      />
                    ))}
                    {foldReviewQueue && !reviewQueueExpanded && (
                      <button
                        type="button"
                        onClick={() => setReviewQueueExpanded(true)}
                        className="w-full text-left p-3 bg-panel border border-line rounded-[var(--radius-md)] text-ink-3 text-sm hover:bg-paper-2 transition-colors"
                      >
                        {reviewQueueLabel} · {t('pages.pain.goToGovernance')}
                      </button>
                    )}
                    {(!foldReviewQueue || reviewQueueExpanded) && inReview.map((record) => (
                      <EvidenceChainCard
                        key={record.id}
                        record={record}
                        expanded={expandedIds.has(record.id)}
                        onToggle={() => onToggle(record.id)}
                        t={t}
                      />
                    ))}
                    {foldReviewQueue && reviewQueueExpanded && (
                      <button
                        type="button"
                        onClick={() => setReviewQueueExpanded(false)}
                        className="font-mono text-caption text-ink-4 hover:text-ink-3 transition-colors"
                      >
                        {reviewQueueLabel} ▲
                      </button>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div key={group}>
                <div className="font-mono text-eyebrow uppercase tracking-[0.12em] text-ink-4 mb-3">
                  {t(`pages.pain.group_${group}`)} ({records.length})
                </div>
                <div className="space-y-4">
                  {records.map((record) => (
                    <EvidenceChainCard
                      key={record.id}
                      record={record}
                      expanded={expandedIds.has(record.id)}
                      onToggle={() => onToggle(record.id)}
                      t={t}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Generated-at timestamp */}
      <div className="mt-8 font-mono text-caption text-ink-4">
        {t('pages.pain.generatedAt')}: {formatDateTime(data.generatedAt)}
      </div>
    </>
  );
}

// ── Empty state (E section: guide next step, not "暂无数据") ──────────────────

function EmptyState({ t }: { t: (key: string) => string }) {
  // 1D (F-37): an empty list is a normal first-run state — neutral colour, one
  // next step, no alarm. It previously read like a warning box.
  return (
    <div className="py-6">
      <StatePanel
        kind="first-run"
        title={t('pages.pain.emptyTitle')}
        body={t('pages.pain.emptyDescription')}
        action={{ label: t('pages.pain.emptyAction'), to: '/focus' }}
        testId="pain-empty-state"
      />
    </div>
  );
}

// ── Evidence chain card (single-item, three-layer structure) ───────────────────

interface EvidenceChainCardProps {
  record: EvidenceChainRecordData;
  expanded: boolean;
  onToggle: () => void;
  t: (key: string) => string;
}

function EvidenceChainCard({ record, expanded, onToggle, t }: EvidenceChainCardProps) {
  const [copied, setCopied] = useState(false);
  const navigate = useNavigate();
  const layer2Empty = isLayer2EffectivelyEmpty(record);
  const stateVariant = stateToVariant(record.state);
  const stateLabel = enumLabel('evidenceState', record.state, t);
  // SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6.4: three display tiers.
  // - verified Owner authorization → neutral "agent reported" wording;
  // - MCP agent-assisted record WITHOUT provenance → "authorization unverified";
  // - everything else → the existing (now neutral) source-kind label.
  // Missing provenance is never read as Owner authorization, and the raw enum
  // literal must never reach the Owner.
  const provenanceBadge = resolveProvenanceBadge(record);
  const sourceLabel = resolveSourceDisplayLabel(record, t);

  const layers = buildCardLayers(record, t);

  // Confidence label — resolve via enumLabel for consistent i18n
  // B1-03: the raw confidence score (0.82) is a technical value; the reading
  // path only carries the qualitative label.
  const confidenceDisplay = layers.layer2.confidence
    ? enumLabel('confidence', layers.layer2.confidence.label, t)
    : null;

  return (
    <article className="governance-record" data-testid={`pain-record-${record.id}`}>
      <header className="mb-3">
        {/* Layer 1: Status badges + source + timestamp */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant={stateVariant}>{stateLabel}</Badge>
            <Badge
              variant="outline"
              data-testid={`pain-provenance-${record.id}`}
              data-provenance-kind={provenanceBadge.kind}
            >
              {sourceLabel}
            </Badge>
            {/* PRI-625 Slice D: evidence host attribution (SPEC §15). */}
            {record.hostKind && record.hostKind !== 'unknown' && (
              <Badge variant="secondary">{t(`pages.pain.hostKind.${record.hostKind}`)}</Badge>
            )}
            {record.workspace != null && <SourceChip source={record.workspace} />}
            {record.admissionDecision && (
              <Badge variant="secondary">
                {enumLabel('admission', record.admissionDecision, t)}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="ghost"
              size="sm"
              data-testid={`pain-feedback-${record.id}`}
              onClick={() => {
                const params = new URLSearchParams({ source: "pain_page", painId: record.id });
                // The report is about one workspace's record: the form opens on that workspace.
                if (record.workspace != null) params.set("workspaceRef", record.workspace.workspaceRef);
                navigate(`/report-problem?${params.toString()}`);
              }}
            >
              {t('pages.reportProblem.entryFeedback')}
            </Button>
            <span className="font-mono text-caption text-ink-4 whitespace-nowrap">
              {formatDateTime(record.observedAt)}
            </span>
          </div>
        </div>
      </header>

      {/* Layer 2: Human-readable content */}
      <div className="space-y-3 mb-4">
        {/* Trigger behavior */}
        <div>
          {layer2Empty ? (
            <p className="text-ink-3 text-sm italic leading-relaxed">
              {t('pages.pain.noHumanSummary')}
            </p>
          ) : (
            <h3 className="text-subtitle font-semibold leading-relaxed text-ink">{layers.layer2.triggerSummary}</h3>
          )}
        </div>

        {/* PD's conclusion — only when a candidate title exists AND it is not
            the same sentence already shown as the trigger summary (the two
            fields often carry identical text; repeating it reads as two
            findings). */}
        {layers.layer2.conclusion && layers.layer2.conclusion.trim() !== layers.layer2.triggerSummary.trim() && (
          <div>
            <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
              {t('pages.pain.fieldConclusion')}
            </div>
            <p className="text-ink text-sm leading-relaxed font-medium">{layers.layer2.conclusion}</p>
          </div>
        )}

        {record.hardRuleAssessment && (
          <p data-testid="intent-rule-assessment-result" className="text-body leading-relaxed text-ink-2">
            {t(`pages.intent.escalate.result.${record.hardRuleAssessment}`)}
          </p>
        )}

        {/* Failure reason for failed/retry states */}
        {layers.layer2.failureReason && (
          <div>
            <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
              {t('pages.pain.fieldFailureReason')}
            </div>
            <p className="text-danger text-sm leading-relaxed">{layers.layer2.failureReason}</p>
          </div>
        )}

        {/* Degraded reason at record level */}
        {layers.layer2.degradedReason && (
          <div>
            <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
              {t('pages.pain.fieldDegradedReason')}
            </div>
            <p className="text-amber text-sm leading-relaxed">{humanizeRuntimeText(layers.layer2.degradedReason).text}</p>
          </div>
        )}

        {/* Next action guidance */}
        {layers.layer2.nextAction && (
          <div>
            <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
              {t('pages.pain.fieldNextAction')}
            </div>
            <p className="text-ink-2 text-sm leading-relaxed">{humanizeRuntimeText(layers.layer2.nextAction).text}</p>
          </div>
        )}
      </div>

      {(layers.layer2.applicability || confidenceDisplay) && (
        <details className="mb-4 border-t border-line pt-3 text-body">
          <summary className="cursor-pointer text-gov">{t('pages.pain.analysisDisclosure')}</summary>
          <div className="mt-3 space-y-3">
            {/* Applicability (conditional: candidateSummary or rootCauseSummary) */}
            {layers.layer2.applicability && (
              <div>
                <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
                  {t('pages.pain.fieldApplicability')}
                </div>
                <p className="text-ink-2 text-sm leading-relaxed">{layers.layer2.applicability}</p>
              </div>
            )}

            {/* Confidence (conditional: confidence exists) */}
            {confidenceDisplay && (
              <div>
                <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
                  {t('pages.pain.fieldConfidence')}
                </div>
                <p className="text-ink-2 text-sm">{confidenceDisplay}</p>
              </div>
            )}

          </div>
        </details>
      )}

      {/* P1-1/P1-2: original correction evidence + the assistant turn it
          refers to. Shown for correction-sourced records only; when the
          evidence was not persisted the panel says so instead of inventing
          a summary. */}
      {(record.correctionEvidence || record.sourceKind === 'user_correction') && (
        <CorrectionEvidencePanel
          evidence={record.correctionEvidence}
          sourceLabel={sourceLabel}
          source={record.workspace ?? null}
          t={t}
        />
      )}

      {/* PRI-469: Intent Tension panel (SPEC §22.1.2)
          Rendered only when shouldRenderIntentTensionPanel returns true.
          SPEC §22.1.3: source='none' is suppressed (no high-salience panel).
          SPEC §22.1.4: follow-up actions are NOT shown in PRI-469 (stub returns false).
          The panel is a distinct visual block between Layer 2 and Layer 3. */}
      {shouldRenderIntentTensionPanel(layers.layer2.intentTension) && (
        <IntentTensionPanel
          tension={layers.layer2.intentTension}
          recordId={record.id}
          painId={record.canonicalPainId ?? record.id}
          taskId={record.linkedTaskId ?? undefined}
          linkedCandidateId={record.linkedCandidateId ?? undefined}
          source={record.workspace ?? null}
          t={t}
        />
      )}

      {/* Layer 3: Debug IDs — hidden by default; copy button is primary action */}
      <div className="mt-4 pt-3 border-t border-line">
        <div className="flex items-center gap-3 flex-wrap">
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(buildDebugIdSummary(record, t));
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              } catch (error) {
                // clipboard unavailable — expand details as fallback
                console.warn("Debug ID copy failed; falling back to expanded details.", error);
                if (!expanded) onToggle();
              }
            }}
            className="font-mono text-caption h-7"
          >
            {copied ? t('pages.pain.copied') : t('pages.pain.copyDebugId')}
          </Button>
          <button
            type="button"
            data-testid={`pain-expand-${record.id}`}
            onClick={onToggle}
            aria-expanded={expanded}
            className="font-mono text-caption text-ink-4 hover:text-ink-3 transition-colors underline-offset-2 hover:underline"
          >
            {t('pages.pain.expandTechDetails')}
          </button>
        </div>
        {expanded && (
          <div
            className="mt-3 p-3 bg-paper-2 border border-line rounded-[var(--radius-sm)]"
            data-testid={`pain-tech-details-${record.id}`}
          >
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-body">
              <span className="font-mono text-ink-4">{t('pages.pain.chainId')}</span>
              <span className="font-mono text-ink-2">{layers.layer3.id}</span>

              {layers.layer3.linkedTaskId && (
                <>
                  <span className="font-mono text-ink-4">{t('pages.pain.chainTaskId')}</span>
                  <span className="font-mono text-ink-2">{layers.layer3.linkedTaskId}</span>
                </>
              )}

              {layers.layer3.linkedTaskStatus && (
                <>
                  <span className="font-mono text-ink-4">{t('pages.pain.chainTaskStatus')}</span>
                  <span className="font-mono text-ink-2">{layers.layer3.linkedTaskStatus}</span>
                </>
              )}

              {layers.layer3.linkedCandidateId && (
                <>
                  <span className="font-mono text-ink-4">{t('pages.pain.chainCandidateId')}</span>
                  <span className="font-mono text-ink-2">{layers.layer3.linkedCandidateId}</span>
                </>
              )}

              {layers.layer3.linkedPrincipleId && (
                <>
                  <span className="font-mono text-ink-4">{t('pages.pain.chainPrincipleId')}</span>
                  <span className="font-mono text-ink-2">{layers.layer3.linkedPrincipleId}</span>
                </>
              )}

              {layers.layer3.internalizationTaskId && (
                <>
                  <span className="font-mono text-ink-4">{t('pages.pain.chainInternalizationTask')}</span>
                  <span className="font-mono text-ink-2">{layers.layer3.internalizationTaskId}</span>
                </>
              )}

              {layers.layer3.dreamerTaskStatus && (
                <>
                  <span className="font-mono text-ink-4">{t('pages.pain.chainDreamerStatus')}</span>
                  <span className="font-mono text-ink-2">{layers.layer3.dreamerTaskStatus}</span>
                </>
              )}

              <span className="font-mono text-ink-4">{t('pages.pain.chainSourceKind')}</span>
              <span className="font-mono text-ink-2">{layers.layer3.sourceLabel}</span>

              <span className="font-mono text-ink-4">{t('pages.pain.chainState')}</span>
              <span className="font-mono text-ink-2">{layers.layer3.state}</span>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}

// ── P1-1 / P1-2: Original correction evidence ─────────────────────────────────

type AssistantTurnState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'loaded'; turn: AssistantTurnData }
  | { status: 'error'; message: string };

interface CorrectionEvidencePanelProps {
  evidence?: CorrectionEvidenceData;
  /** Already-resolved, Owner-facing source label (never a raw enum literal). */
  sourceLabel: string;
  /** The workspace the record is a record of: the assistant turn is read there. */
  source: ItemSource | null;
  t: (key: string) => string;
}

/**
 * CorrectionEvidencePanel — shows the persisted original correction text and,
 * side by side, the assistant output it refers to.
 *
 * Both texts are rendered as verbatim `<pre>` nodes: React escapes them, so
 * markdown symbols and HTML never render — the Owner compares characters, not
 * a re-formatted rendition. When the evidence is missing the panel states that
 * explicitly instead of inventing a summary.
 */
function CorrectionEvidencePanel({ evidence, sourceLabel, source, t }: CorrectionEvidencePanelProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [turnState, setTurnState] = useState<AssistantTurnState>({ status: 'idle' });

  const turnId = evidence?.referencesAssistantTurnId;
  const sessionId = evidence?.sessionId;

  useEffect(() => {
    if (!open || turnId === undefined || turnState.status !== 'idle') return;
    let cancelled = false;
    setTurnState({ status: 'loading' });
    void fetchAssistantTurn(turnId, sessionId, source).then((result) => {
      if (cancelled) return;
      if (result.success) {
        setTurnState({ status: 'loaded', turn: result.data });
      } else {
        setTurnState({
          status: 'error',
          message: result.error || t('pages.pain.assistantOriginalOutputUnavailable'),
        });
      }
    });
    return () => { cancelled = true; };
  }, [open, turnId, sessionId, turnState.status, t]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 2000);
    } catch (error) {
      // Clipboard unavailable (permissions/insecure context): the text is
      // already on screen and selectable, so this is not a blocker.
      console.warn('Correction evidence copy failed.', error);
    }
  };

  // Missing evidence: state it plainly, immediately — no expand needed.
  if (!evidence) {
    return (
      <section
        className="mt-4 p-3 border border-line rounded-[var(--radius-sm)] bg-paper-2"
        aria-label={t('pages.pain.correctionEvidenceTitle')}
        data-testid="correction-evidence-unavailable"
      >
        <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
          {t('pages.pain.correctionEvidenceTitle')}
        </div>
        <p className="text-amber text-sm font-medium">
          {t('pages.pain.correctionEvidenceUnavailable')}
        </p>
        <p className="text-ink-4 text-caption leading-relaxed mt-1">
          {t('pages.pain.correctionEvidenceUnavailableHint')}
        </p>
      </section>
    );
  }

  return (
    <section
      className="mt-4 p-3 border border-line rounded-[var(--radius-sm)] bg-paper-2"
      aria-label={t('pages.pain.correctionEvidenceTitle')}
      data-testid="correction-evidence-panel"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
          {t('pages.pain.correctionEvidenceTitle')}
        </div>
        <button
          type="button"
          data-testid="correction-evidence-toggle"
          onClick={() => setOpen((prev) => !prev)}
          className="font-mono text-caption text-ink-3 hover:text-ink-2 transition-colors underline-offset-2 hover:underline"
        >
          {open
            ? t('pages.pain.correctionEvidenceHide')
            : t('pages.pain.correctionEvidenceShow')}
        </button>
      </div>

      {open && (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body mt-2">
            <dt className="font-mono text-ink-4">{t('pages.pain.correctionEvidenceSourceLabel')}</dt>
            <dd className="text-ink-2" data-testid="correction-evidence-source">{sourceLabel}</dd>

            {evidence.sessionId && (
              <>
                <dt className="font-mono text-ink-4">{t('pages.pain.correctionEvidenceSessionLabel')}</dt>
                <dd className="font-mono text-ink-2 break-all" data-testid="correction-evidence-session">
                  {evidence.sessionId}
                </dd>
              </>
            )}

            {evidence.turnIndex !== undefined && (
              <>
                <dt className="font-mono text-ink-4">{t('pages.pain.correctionEvidenceTurnIndexLabel')}</dt>
                <dd className="font-mono text-ink-2" data-testid="correction-evidence-turn-index">
                  {evidence.turnIndex}
                </dd>
              </>
            )}

            {evidence.referencesAssistantTurnId !== undefined && (
              <>
                <dt className="font-mono text-ink-4">{t('pages.pain.correctionEvidenceReferencesTurnLabel')}</dt>
                <dd className="font-mono text-ink-2" data-testid="correction-evidence-turn-id">
                  #{evidence.referencesAssistantTurnId}
                </dd>
              </>
            )}

            {evidence.occurredAt && (
              <>
                <dt className="font-mono text-ink-4">{t('pages.pain.correctionEvidenceOccurredAtLabel')}</dt>
                <dd className="text-ink-2" data-testid="correction-evidence-occurred-at">
                  {formatDateTime(evidence.occurredAt)}
                </dd>
              </>
            )}
          </dl>

          <div className="mt-3 grid gap-3 md:grid-cols-2">
            {/* Verbatim Owner correction */}
            <div className="min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                  {t('pages.pain.correctionEvidenceOriginalLabel')}
                </span>
                <button
                  type="button"
                  data-testid="correction-evidence-copy"
                  onClick={() => void copyText('correction', evidence.text)}
                  className="font-mono text-caption text-ink-4 hover:text-ink-2 transition-colors"
                >
                  {copied === 'correction'
                    ? t('pages.pain.correctionEvidenceCopied')
                    : t('pages.pain.correctionEvidenceCopy')}
                </button>
              </div>
              <pre
                data-testid="correction-evidence-text"
                className="font-mono text-[12px] text-ink-2 whitespace-pre-wrap break-words bg-surface p-2 rounded-[var(--radius-sm)] border border-line max-h-60 overflow-y-auto"
              >
                {evidence.text}
              </pre>
            </div>

            {/* Verbatim assistant output */}
            <div className="min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                  {t('pages.pain.assistantOriginalOutputLabel')}
                </span>
                {turnState.status === 'loaded' && (
                  <button
                    type="button"
                    data-testid="assistant-turn-copy"
                    onClick={() => void copyText('turn', turnState.turn.text)}
                    className="font-mono text-caption text-ink-4 hover:text-ink-2 transition-colors"
                  >
                    {copied === 'turn'
                      ? t('pages.pain.correctionEvidenceCopied')
                      : t('pages.pain.assistantOriginalOutputCopy')}
                  </button>
                )}
              </div>

              {turnId === undefined && (
                <p className="text-ink-4 text-caption leading-relaxed" data-testid="assistant-turn-no-reference">
                  {t('pages.pain.assistantOriginalOutputNoReference')}
                </p>
              )}

              {turnId !== undefined && turnState.status === 'loading' && (
                <p className="text-ink-4 text-caption italic" data-testid="assistant-turn-loading">
                  {t('pages.pain.assistantOriginalOutputLoading')}
                </p>
              )}

              {turnId !== undefined && turnState.status === 'error' && (
                <p className="text-amber text-caption" data-testid="assistant-turn-unavailable">
                  {t('pages.pain.assistantOriginalOutputUnavailable')}: {turnState.message}
                </p>
              )}

              {turnState.status === 'loaded' && (
                <>
                  <pre
                    data-testid="assistant-turn-text"
                    className="font-mono text-[12px] text-ink-2 whitespace-pre-wrap break-words bg-surface p-2 rounded-[var(--radius-sm)] border border-line max-h-60 overflow-y-auto"
                  >
                    {turnState.turn.text}
                  </pre>
                  <p className="font-mono text-caption text-ink-4 mt-1" data-testid="assistant-turn-meta">
                    {t('pages.pain.correctionEvidenceSessionLabel')}: {turnState.turn.sessionId}
                    {' · '}
                    {t('pages.pain.correctionEvidenceReferencesTurnLabel')}: #{turnState.turn.id}
                  </p>
                  {turnState.turn.textSource === 'sanitized' && (
                    <p className="text-ink-4 text-caption leading-relaxed mt-1">
                      {t('pages.pain.assistantOriginalOutputSanitizedNote')}
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function stateToVariant(state: EvidenceChainStateData): 'default' | 'amber' | 'green' | 'destructive' | 'secondary' {
  switch (state) {
    case 'evidence-only':
      return 'secondary';
    case 'recorded-only':
    case 'diagnosis-queued':
    case 'diagnosis-running':
    case 'internalization-pending':
    case 'internalization-running':
      return 'amber';
    case 'diagnosis-succeeded':
    case 'candidate-generated':
    case 'internalization-succeeded':
    case 'owner-reviewable':
      return 'green';
    case 'diagnosis-failed':
    case 'internalization-failed':
      return 'destructive';
    case 'diagnosis-retry-wait':
      return 'amber';
    case 'malformed':
    case 'degraded':
    default:
      return 'secondary';
  }
}

// ── PRI-469: Intent Tension panel (SPEC §22.1) ───────────────────────────────

/**
 * Convert a snake_case enum value to a PascalCase suffix for i18n keys.
 * E.g. 'action_drift' → 'ActionDrift', 'none' → 'None'.
 */
function snakeToPascal(value: string): string {
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/**
 * Resolve an intentTension enum value to its localized label.
 * kind determines the i18n key prefix:
 * - 'source' → pages.pain.intentTensionSource{Pascal}
 * - 'evidenceStrength' → pages.pain.intentTensionEvidenceStrength{Pascal}
 * - 'suggestedAction' → pages.pain.intentTensionSuggestedAction{Pascal}
 */
function intentTensionEnumLabel(
  value: string,
  kind: 'source' | 'evidenceStrength' | 'suggestedAction',
  t: (key: string) => string,
): string {
  const keyPrefix =
    kind === 'source'
      ? 'intentTensionSource'
      : kind === 'evidenceStrength'
        ? 'intentTensionEvidenceStrength'
        : 'intentTensionSuggestedAction';
  return t(`pages.pain.${keyPrefix}${snakeToPascal(value)}`);
}

interface IntentTensionPanelProps {
  tension: IntentTensionData;
  recordId: string;
  painId?: string;
  taskId?: string;
  linkedCandidateId?: string;
  /** The workspace the record is a record of: its decisions are read and written there. */
  source?: ItemSource | null;
  t: (key: string) => string;
}

/**
 * IntentTensionPanel — renders the intent tension decision panel (SPEC §22.1.2).
 *
 * This panel is rendered only when shouldRenderIntentTensionPanel returns true
 * (i.e., tension is non-null AND source !== 'none' per SPEC §22.1.3).
 *
 * Follow-up actions (SPEC §22.1.4) appear only after a decision is persisted
 * (PRI-471). The FollowUpActions component is rendered inside OwnerDecisionPanel
 * when shouldRenderFollowUpActions returns true.
 *
 * Accessibility (EP-09):
 * - Uses semantic <section> with aria-label
 * - Uses <dl>/<dt>/<dd> for label-value pairs
 * - Color is not the only indicator (text labels always present)
 */
function IntentTensionPanel({ tension, recordId, painId, taskId, linkedCandidateId, source = null, t }: IntentTensionPanelProps) {
  const sourceLabel = intentTensionEnumLabel(tension.source, 'source', t);
  const strengthLabel = intentTensionEnumLabel(tension.evidenceStrength, 'evidenceStrength', t);
  const actionLabel = intentTensionEnumLabel(tension.suggestedOwnerAction, 'suggestedAction', t);

  return (
    <section
      className="mt-4 p-4 border border-line rounded-[var(--radius-sm)] bg-paper-2"
      aria-label={t('pages.pain.intentTensionTitle')}
    >
      {/* Panel title */}
      <h4 className="text-body font-semibold text-ink mb-3 flex items-center gap-2">
        <span aria-hidden="true" className="inline-block w-1.5 h-1.5 rounded-full bg-amber" />
        {t('pages.pain.intentTensionTitle')}
      </h4>

      {/* Label-value pairs */}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-body">
        <dt className="font-mono text-ink-4">{t('pages.pain.intentTensionSourceLabel')}</dt>
        <dd className="text-ink-2">{sourceLabel}</dd>

        <dt className="font-mono text-ink-4">{t('pages.pain.intentTensionEvidenceStrengthLabel')}</dt>
        <dd className="text-ink-2">{strengthLabel}</dd>

        <dt className="font-mono text-ink-4">{t('pages.pain.intentTensionSuggestedActionLabel')}</dt>
        <dd className="text-ink-2 font-medium">{actionLabel}</dd>
      </dl>

      {/* Related INTENT fields */}
      {tension.relatedIntentFields.length > 0 && (
        <div className="mt-3">
          <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
            {t('pages.pain.intentTensionRelatedIntentFieldsLabel')}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {tension.relatedIntentFields.map((field, idx) => (
              <Badge key={`${field}-${idx}`} variant="outline">
                {field}
              </Badge>
            ))}
          </div>
        </div>
      )}

      {/* Evidence list */}
      {tension.evidence.length > 0 && (
        <div className="mt-3">
          <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
            {t('pages.pain.intentTensionEvidenceLabel')}
          </div>
          <ul className="text-ink-2 text-sm leading-relaxed space-y-1">
            {tension.evidence.map((item, idx) => (
              <li key={`${idx}-${item.slice(0, 12)}`} className="pl-3 relative before:content-[''] before:absolute before:left-0 before:top-2 before:w-1 before:h-1 before:rounded-full before:bg-ink-4">
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Explanation */}
      <div className="mt-3">
        <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
          {t('pages.pain.intentTensionExplanationLabel')}
        </div>
        <p className="text-ink-2 text-sm leading-relaxed">{tension.explanation}</p>
      </div>

      {/* Optional INTENT doc hash */}
      {tension.intentDocHash && (
        <div className="mt-3">
          <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
            {t('pages.pain.intentTensionIntentDocHashLabel')}
          </div>
          <p className="font-mono text-caption text-ink-3 break-all">{tension.intentDocHash}</p>
        </div>
      )}

      {/* PRI-470: Owner Decision Panel (SPEC §22.1.4)
          Renders the Owner decision flow. Follow-up actions appear only
          after a decision is persisted (shouldRenderFollowUpActions). */}
      <OwnerDecisionPanel
        tension={tension}
        recordId={recordId}
        painId={painId}
        taskId={taskId}
        linkedCandidateId={linkedCandidateId}
        source={source}
        t={t}
      />
    </section>
  );
}

// ── PRI-470: Owner Decision Panel (SPEC §22.1.4) ─────────────────────────────

interface OwnerDecisionPanelProps {
  tension: IntentTensionData;
  recordId: string;
  painId?: string;
  taskId?: string;
  linkedCandidateId?: string;
  source?: ItemSource | null;
  t: (key: string) => string;
}

type DecisionPanelState = 'idle' | 'submitting' | 'recorded' | 'error';
type DecisionLoadState = 'loading' | 'loaded' | 'error';

const OWNER_ACTION_BUTTONS: ReadonlyArray<{
  action: string;
  labelKey: string;
}> = [
  { action: 'confirm_drift', labelKey: 'pages.pain.ownerDecisionSubmitConfirmDrift' },
  { action: 'revise_intent', labelKey: 'pages.pain.ownerDecisionSubmitReviseIntent' },
  { action: 'observe', labelKey: 'pages.pain.ownerDecisionSubmitObserve' },
  { action: 'dismiss', labelKey: 'pages.pain.ownerDecisionSubmitDismiss' },
  { action: 'promote_to_principle', labelKey: 'pages.pain.ownerDecisionSubmitPromoteToPrinciple' },
  { action: 'promote_to_rulehost', labelKey: 'pages.pain.ownerDecisionSubmitPromoteToRulehost' },
];

/**
 * SPEC §22.1.3 + §24.5: each `source` value has exactly ONE primary action.
 * - action_drift     → Confirm Drift (primary)
 * - intent_suspect   → Revise Intent (primary)
 * - healthy_tension  → Observe (primary)
 * - none             → (no decision panel rendered — handled by shouldRenderIntentTensionPanel)
 *
 * The primary button uses `variant="default"` (the Button component's primary
 * style: bg-gov text-paper); all others use `variant="outline"`.
 * This satisfies §24.5 acceptance criterion 4: "primary action 不相同，且每种状态只有一个 primary".
 */
const PRIMARY_ACTION_BY_SOURCE: Record<string, string> = {
  action_drift: 'confirm_drift',
  intent_suspect: 'revise_intent',
  healthy_tension: 'observe',
};

/**
 * OwnerDecisionPanel — renders the Owner decision flow for an intent tension.
 *
 * State machine: 'idle' | 'submitting' | 'recorded' | 'error'
 * - On mount, fetches existing decisions by painId (or taskId fallback).
 * - Shows 6 action buttons + optional note input.
 * - On submit, calls buildIntentDecisionPayload + recordIntentDecision.
 * - Follow-up actions placeholder appears when existingDecisions is non-empty.
 *
 * Accessibility (EP-09):
 * - Uses semantic <section> with aria-label
 * - Buttons have descriptive text labels
 */
function OwnerDecisionPanel({ tension, recordId, painId, taskId, linkedCandidateId, source = null, t }: OwnerDecisionPanelProps) {
  const [panelState, setPanelState] = useState<DecisionPanelState>('idle');
  const [loadState, setLoadState] = useState<DecisionLoadState>('loading');
  const [existingDecisions, setExistingDecisions] = useState<IntentDecisionRecordData[]>([]);
  const [note, setNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Fetch existing decisions on mount — use painId when available, fall back to taskId.
  useEffect(() => {
    let cancelled = false;
    const loadExisting = async () => {
      setLoadState('loading');
      const hasPainId = painId !== undefined && painId.length > 0;
      const hasTaskId = taskId !== undefined && taskId.length > 0;
      if (!hasPainId && !hasTaskId) {
        // Nothing to query by — skip loading, treat as empty.
        if (!cancelled) setLoadState('loaded');
        return;
      }
      // The record's decisions live in the record's own workspace.
      const result = await (hasPainId
        ? listIntentDecisionsByPainId(painId!, source)
        : listIntentDecisionsByTaskId(taskId!, source));
      if (cancelled) return;
      if (!result.success) {
        setLoadState('error');
        return;
      }
      setExistingDecisions(result.data);
      setLoadState('loaded');
    };
    void loadExisting();
    return () => { cancelled = true; };
  }, [painId, taskId, source]);

  const handleSubmit = async (ownerAction: string) => {
    setPanelState('submitting');
    setErrorMsg(null);
    // P0 fix (PRI-471): server requires a caller-supplied decision id.
    // Use crypto.randomUUID() — available in modern browsers and Node 19+.
    // Fallback to a timestamp-based id if crypto is unavailable (defensive).
    const decisionId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID()
      : 'decision-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    const context: IntentDecisionContext = {
      id: decisionId,
      recordId,
      painId,
      taskId,
      intentDocHash: tension.intentDocHash,
      // P0-2: selector hint only — the server verifies this candidate against
      // persisted lineage and derives the contract digest itself.
      candidateId: linkedCandidateId,
    };
    const payload = buildIntentDecisionPayload(tension, context, { ownerAction, note });
    const result = await recordIntentDecision(payload, source);
    if (!result.success) {
      setPanelState('error');
      setErrorMsg(result.error ?? t('pages.pain.ownerDecisionFailed'));
      return;
    }
    setPanelState('recorded');
    // Add the new decision so follow-up actions appear.
    setExistingDecisions([result.data.record, ...existingDecisions]);
  };

  const hasExisting = existingDecisions.length > 0;
  const showFollowUp = shouldRenderFollowUpActions(existingDecisions);
  // PRI-471: the most recent decision drives which follow-up actions are shown.
  // Decisions are sorted DESC by createdAt (server side), so [0] is the latest.
  const latestDecision = existingDecisions[0];

  return (
    <div className="mt-4 pt-3 border-t border-line">
      <h5 className="text-body font-semibold text-ink mb-1">
        {t('pages.pain.ownerDecisionPanelTitle')}
      </h5>
      <p className="text-ink-3 text-[12px] leading-relaxed mb-3">
        {t('pages.pain.ownerDecisionPanelSubtitle')}
      </p>

      {/* Loading existing decisions */}
      {loadState === 'loading' && (
        <p className="text-ink-4 text-[12px] italic">
          {t('pages.pain.ownerDecisionLoadingExisting')}
        </p>
      )}

      {/* Failed to load existing decisions */}
      {loadState === 'error' && (
        <p className="text-amber text-[12px]">
          {t('pages.pain.ownerDecisionLoadFailed')}
        </p>
      )}

      {/* Existing decision banner */}
      {loadState === 'loaded' && hasExisting && panelState !== 'recorded' && (
        <p className="text-ink-3 text-[12px] mb-3 italic">
          {t('pages.pain.ownerDecisionExisting')}
        </p>
      )}

      {/* Recorded success message */}
      {panelState === 'recorded' && (
        <p className="text-emerald text-[12px] mb-3 font-medium">
          {t('pages.pain.ownerDecisionRecorded')}
        </p>
      )}

      {/* Error message */}
      {panelState === 'error' && errorMsg && (
        <p className="text-danger text-[12px] mb-3">
          {t('pages.pain.ownerDecisionFailed')}: {errorMsg}
        </p>
      )}

      {/* Note input (optional) — disabled during submission or after recorded */}
      {panelState !== 'recorded' && loadState === 'loaded' && (
        <>
          <div className="mb-3">
            <label className="block font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
              {t('pages.pain.ownerDecisionNoteLabel')}
            </label>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('pages.pain.ownerDecisionNotePlaceholder')}
              disabled={panelState === 'submitting'}
              className="w-full px-3 py-1.5 text-body bg-surface border border-line rounded-[var(--radius-sm)] text-ink-2 focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2 disabled:opacity-50"
            />
          </div>

          {/* Action buttons */}
          <div className="flex flex-wrap gap-2">
            {OWNER_ACTION_BUTTONS.map(({ action, labelKey }) => {
              // SPEC §22.1.3: the source determines which single button is primary.
              const isPrimary = PRIMARY_ACTION_BY_SOURCE[tension.source] === action;
              return (
                <Button
                  key={action}
                  variant={isPrimary ? 'default' : 'outline'}
                  size="sm"
                  disabled={panelState === 'submitting'}
                  onClick={() => void handleSubmit(action)}
                >
                  {panelState === 'submitting'
                    ? t('pages.pain.ownerDecisionSubmitting')
                    : t(labelKey)}
                </Button>
              );
            })}
          </div>
        </>
      )}

      {/* PRI-471: Follow-up actions (SPEC §22.1.4)
          Rendered only after a decision is persisted (showFollowUp gate).
          The latest decision's ownerAction determines which actions appear. */}
      {showFollowUp && latestDecision && (
        <FollowUpActions
          decision={latestDecision}
          linkedCandidateId={linkedCandidateId}
          source={source}
          onDecisionUpdated={(updated) => {
            // Replace the updated decision in the list (idempotent on id).
            setExistingDecisions((prev) =>
              prev.map((d) => (d.id === updated.id ? updated : d)),
            );
          }}
          t={t}
        />
      )}
    </div>
  );
}

// ── PRI-471: Follow-up Actions (SPEC §22.1.4) ────────────────────────────────

interface FollowUpActionsProps {
  decision: IntentDecisionRecordData;
  /** The candidate id linked to this pain record (from evidence chain), if any. */
  linkedCandidateId?: string;
  /** Callback invoked after a successful follow-up dispatch updates the record. */
  onDecisionUpdated: (updated: IntentDecisionRecordData) => void;
  /** The workspace the record is a record of: the follow-up is dispatched there. */
  source?: ItemSource | null;
  t: (key: string) => string;
}

type FollowUpBusyState = 'idle' | 'dispatching' | 'dispatched' | 'error';

/**
 * FollowUpActions — renders the governed follow-up actions available after an
 * Owner decision has been persisted (SPEC §22.1.4).
 *
 * Which actions are shown depends on the decision's `ownerAction`:
 * - `confirm_drift` → "Link Existing Candidate" (links to the evidence chain's
 *   linkedCandidateId, or prompts the Owner to enter one if not available).
 * - `promote_to_rulehost` → "View RuleHost Guidance" (returns CLI command).
 * - `revise_intent` → "View Intent Patch Proposal" (returns read-only markdown).
 * - `observe` / `dismiss` → no follow-up actions rendered (SPEC §22.1.4).
 *
 * Boundaries respected:
 * - No new activation channel — `link_candidate` only records an audit link.
 * - No SkillFileWriter, no auto-modification of INTENT.md — the patch proposal
 *   is display-only.
 * - No direct rule creation — `guide_rulehost` only returns CLI guidance.
 *
 * Accessibility (EP-09):
 * - Uses semantic <section> with aria-label
 * - Buttons have descriptive text labels
 * - Status messages use role="status" for screen readers
 */
function FollowUpActions({ decision, linkedCandidateId, onDecisionUpdated, source = null, t }: FollowUpActionsProps) {
  const [busyState, setBusyState] = useState<FollowUpBusyState>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [response, setResponse] = useState<FollowUpResponseData | null>(null);

  const ownerAction = decision.ownerAction;
  // SPEC §22.1.4: observe and dismiss record decisions without follow-up actions.
  if (ownerAction === 'observe' || ownerAction === 'dismiss') {
    return null;
  }

  const handleDispatch = async (type: 'link_candidate' | 'guide_rulehost' | 'generate_patch_proposal') => {
    setBusyState('dispatching');
    setErrorMsg(null);
    setResponse(null);
    // Trim the candidate id so leading/trailing whitespace never reaches the
    // audit trail (the disable-check already trims; the payload must match it).
    // The server re-trims as the trust-boundary authority (EP-01).
    // B4-01: the candidate is carried by the evidence chain. There is no
    // manual id entry anymore — without a linked candidate the action is not
    // offered at all.
    const payload = type === 'link_candidate'
      ? { type, candidateId: (linkedCandidateId ?? '').trim() }
      : { type };
    const result = await dispatchFollowUp(decision.id, payload, source);
    if (!result.success) {
      setBusyState('error');
      setErrorMsg(result.error ?? t('pages.pain.followUpDispatchFailed'));
      return;
    }
    setBusyState('dispatched');
    setResponse(result.data);
    // For follow-up types that update the record (link_candidate,
    // generate_patch_proposal), propagate the updated record up so the
    // parent's existingDecisions list stays in sync.
    if (result.data.type === 'link_candidate' || result.data.type === 'generate_patch_proposal') {
      onDecisionUpdated(result.data.record);
    }
  };

  const isDispatching = busyState === 'dispatching';

  return (
    <div className="mt-4 p-3 bg-paper-2 border border-line rounded-[var(--radius-sm)]">
      <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-2">
        {t('pages.pain.followUpActionsTitle')}
      </div>

      {/* confirm_drift → link candidate */}
      {ownerAction === 'confirm_drift' && (
        <div className="space-y-2">
          <p className="text-ink-2 text-body leading-relaxed">
            {t('pages.pain.followUpLinkCandidateDescription')}
          </p>
          {/* B4-01: the candidate comes from the evidence chain. No id entry. */}
          {linkedCandidateId ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={isDispatching}
                onClick={() => void handleDispatch('link_candidate')}
              >
                {isDispatching
                  ? t('pages.pain.followUpDispatching')
                  : t('pages.pain.followUpLinkCandidateButton')}
              </Button>
              <p className="text-ink-4 text-caption italic">
                {t('pages.pain.followUpPrefilledFromEvidenceChain')}
              </p>
            </>
          ) : (
            <p className="text-ink-3 text-body leading-relaxed">
              {t('pages.pain.followUpNoCandidate')}
            </p>
          )}
          {/* After successful link, show the linked candidate id */}
          {busyState === 'dispatched' && response?.type === 'link_candidate' && (
            <p role="status" className="text-emerald text-[12px] font-medium">
              {t('pages.pain.followUpLinkedSuccess')}: <span className="font-mono">{response.linkedCandidateId}</span>
            </p>
          )}
        </div>
      )}

      {/* promote_to_rulehost → view CLI guidance */}
      {ownerAction === 'promote_to_rulehost' && (
        <div className="space-y-2">
          <p className="text-ink-2 text-body leading-relaxed">
            {t('pages.pain.followUpGuideRulehostDescription')}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={isDispatching}
            onClick={() => void handleDispatch('guide_rulehost')}
          >
            {isDispatching
              ? t('pages.pain.followUpDispatching')
              : t('pages.pain.followUpGuideRulehostButton')}
          </Button>
          {busyState === 'dispatched' && response?.type === 'guide_rulehost' && (
            <div role="status" className="mt-2 p-2 bg-surface border border-line rounded-[var(--radius-sm)]">
              <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-1">
                {t('pages.pain.followUpCliCommandLabel')}
              </div>
              <pre className="font-mono text-[12px] text-ink-2 whitespace-pre-wrap break-all">{response.cliCommand}</pre>
              <p className="text-ink-3 text-[12px] mt-2 leading-relaxed">{response.note}</p>
            </div>
          )}
        </div>
      )}

      {/* revise_intent → view patch proposal */}
      {ownerAction === 'revise_intent' && (
        <div className="space-y-2">
          <p className="text-ink-2 text-body leading-relaxed">
            {t('pages.pain.followUpPatchProposalDescription')}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={isDispatching}
            onClick={() => void handleDispatch('generate_patch_proposal')}
          >
            {isDispatching
              ? t('pages.pain.followUpDispatching')
              : t('pages.pain.followUpViewPatchProposalButton')}
          </Button>
          {busyState === 'dispatched' && response?.type === 'generate_patch_proposal' && (
            <div role="status" className="mt-2 p-2 bg-surface border border-line rounded-[var(--radius-sm)]">
              <div className="flex items-center gap-2 mb-2">
                <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4">
                  {t('pages.pain.followUpPatchProposalLabel')}
                </div>
                <Badge variant="outline" className="text-caption">
                  {t('pages.pain.followUpPatchProposalReadOnlyBadge')}
                </Badge>
              </div>
              <pre className="font-mono text-caption text-ink-2 whitespace-pre-wrap break-all bg-paper-2 p-2 rounded-[var(--radius-sm)] border border-line max-h-80 overflow-y-auto">
                {response.patchProposal.markdown}
              </pre>
              <p className="text-amber text-caption mt-2 italic">
                {t('pages.pain.followUpPatchProposalWarning')}
              </p>
            </div>
          )}
        </div>
      )}

      {/* promote_to_principle → same as confirm_drift (link candidate) */}
      {/* SPEC §22.1.4: promote_to_principle follows the same candidate/approval
          chain as confirm_drift. We render the same link-candidate UI. */}
      {ownerAction === 'promote_to_principle' && (
        <div className="space-y-2">
          <p className="text-ink-2 text-body leading-relaxed">
            {t('pages.pain.followUpPromoteToPrincipleDescription')}
          </p>
          {linkedCandidateId ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={isDispatching}
                onClick={() => void handleDispatch('link_candidate')}
              >
                {isDispatching
                  ? t('pages.pain.followUpDispatching')
                  : t('pages.pain.followUpLinkCandidateButton')}
              </Button>
              <p className="text-ink-4 text-caption italic">
                {t('pages.pain.followUpPrefilledFromEvidenceChain')}
              </p>
            </>
          ) : (
            <p className="text-ink-3 text-body leading-relaxed">
              {t('pages.pain.followUpNoCandidate')}
            </p>
          )}
          {busyState === 'dispatched' && response?.type === 'link_candidate' && (
            <p role="status" className="text-emerald text-[12px] font-medium">
              {t('pages.pain.followUpLinkedSuccess')}: <span className="font-mono">{response.linkedCandidateId}</span>
            </p>
          )}
        </div>
      )}

      {/* Error message */}
      {busyState === 'error' && errorMsg && (
        <p role="alert" className="text-danger text-[12px] mt-2">
          {t('pages.pain.followUpDispatchFailed')}: {errorMsg}
        </p>
      )}
    </div>
  );
}
