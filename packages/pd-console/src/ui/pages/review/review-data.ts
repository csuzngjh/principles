/**
 * One read for both daily surfaces (今天 entry + 审查卡).
 *
 * The queue is assembled from the two reads the console already owns:
 * owner decisions and grouped approvals. Nothing is cached and nothing is
 * written; a new visit reads again (DESIGN_BRIEF D1: one refresh, no polling).
 */
import {
  fetchApprovalsGrouped,
  fetchGovernanceExperience,
  fetchOwnerDecisions,
} from '../../api.js';
import type { ApprovalsGroupedData } from '../../utils/validators.js';
import { describeApiError } from '../../utils/technical-detail.js';
import { buildReviewItems, type ReviewItem } from './review-items.js';
import type { Translate } from './review-narrative.js';

export interface ReviewLoadResult {
  items: ReviewItem[];
  /** Reuse the queue snapshot for the visible Today item, without re-fetching it. */
  approvals?: ApprovalsGroupedData;
  workbenchOnly?: boolean;
  /** Failed requests or responses that did not pass validation. */
  unavailable: string[];
  /** Incomplete or non-actionable records reported inside a successful response. */
  statusNotices: string[];
  /** Non-null when nothing at all could be read. */
  fatal: string | null;
  /** Non-null when decisions must stay disabled, with the reason to show. */
  lockedReason: string | null;
  generatedAt: Date;
}

function ownerMessage(raw: string): string {
  return describeApiError(raw).text;
}

export async function loadReviewData(options: {
  featureFlags?: Record<string, { enabled: boolean } | undefined>;
  t: Translate;
}): Promise<ReviewLoadResult> {
  const { t } = options;

  const [decisionsResult, approvalsResult, experienceResult] = await Promise.all([
    fetchOwnerDecisions().catch((error: unknown) => ({
      success: false as const,
      error: error instanceof Error ? error.message : 'unknown_error',
    })),
    fetchApprovalsGrouped().catch((error: unknown) => ({
      success: false as const,
      error: error instanceof Error ? error.message : 'unknown_error',
    })),
    fetchGovernanceExperience().catch((error: unknown) => ({
      success: false as const,
      error: error instanceof Error ? error.message : 'unknown_error',
    })),
  ]);

  const unavailable: string[] = [];
  const decisions = decisionsResult.success ? decisionsResult.data.items : [];
  if (!decisionsResult.success) {
    unavailable.push(t('pages.today.sources.decisions', { reason: ownerMessage(decisionsResult.error) }));
  }
  if (!approvalsResult.success) {
    unavailable.push(t('pages.today.sources.approvals', { reason: ownerMessage(approvalsResult.error) }));
  }
  const approvals = approvalsResult.success ? approvalsResult.data : undefined;
  const readIssues = decisionsResult.success ? decisionsResult.data.readIssues : [];
  const statusNotices: string[] = [];
  if (readIssues.some(issue => issue.reason === 'readiness_not_actionable')) {
    // A grouped detail describes only one example. Do not infer the cause or
    // claim that all omitted rules are waiting for the same thing.
    statusNotices.push(t('pages.today.rulesNotReviewable'));
  }
  if (approvals?.note?.trim() || readIssues.some(issue => issue.reason !== 'readiness_not_actionable')) {
    statusNotices.push(t('pages.today.partial'));
  }
  const items = buildReviewItems(decisions, approvals ?? null);
  const workbenchOnly = decisions.some(decision => decision.kind === 'rulecode_decision'
    || (decision.kind === 'activation_approval' && !items.some(item =>
      item.approval && decision.reviewKey === `apr:${item.approval.record.id}`
      && item.approval.record.artifactId === decision.expectedSourceArtifactId)));

  const fatal = !decisionsResult.success && !approvalsResult.success
    ? ownerMessage(decisionsResult.error)
    : null;

  let lockedReason: string | null = null;
  if (!experienceResult.success) {
    lockedReason = t('pages.focus.workbench.permissionsUnknown');
  } else {
    const { readiness } = experienceResult.data;
    if (readiness.ownerIdentityConfiguration !== 'configured') {
      lockedReason = t('pages.review.lockedIdentity');
    }
  }

  return { items, approvals, workbenchOnly, unavailable, statusNotices, fatal, lockedReason, generatedAt: new Date() };
}
