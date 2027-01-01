/**
 * One read for both daily surfaces (今天 entry + 审查卡).
 *
 * The queue is assembled from the two reads the console already owns — owner
 * decisions and grouped approvals — and paired workspace by workspace. In the
 * all-hosts scope each read is the server's merged read: a decision and an
 * approval are the same fact only inside the workspace that holds both, and a
 * record id means one record of one workspace, never its namesake elsewhere
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 / §4.2). Nothing is
 * cached and nothing is written; a new visit reads again (DESIGN_BRIEF D1: one
 * refresh, no polling).
 */
import {
  fetchApprovalsGrouped,
  fetchGovernanceExperience,
  fetchIntentSummary,
  fetchOwnerDecisions,
  type RulehostEscalationCandidateData,
} from '../../api.js';
import type { ApiResponse } from '../../../types.js';
import type { GovernanceExperienceSnapshot } from '@principles/core/runtime';
import type { ItemSource, MergedSource } from '../../utils/console-target.js';
import { readScopeOf, getConsoleTargetState } from '../../utils/console-target-store.js';
import {
  validateApprovalsGrouped,
  validateIntentSummary,
  validateGovernanceExperienceSnapshot,
  validateOwnerDecisionsData,
} from '../../utils/validators.js';
import type { ApprovalsGroupedData, OwnerDecisionsData } from '../../utils/validators.js';
import { request } from '../../api-client.js';
import { readScoped, readTargets, type WorkspaceAnswer } from '../../utils/scope-read.js';
import { sourceFailureText } from '../../components/scope/read-scope-notice.js';
import { describeApiError } from '../../utils/technical-detail.js';
import { buildReviewItems, type ReviewItem } from './review-items.js';
import type { Translate } from './review-narrative.js';

export interface ReviewLoadResult {
  /** The queue of every workspace of the scope, each item stamped with the workspace it is a record of. */
  items: ReviewItem[];
  /** One workspace's own approvals — what reading a card of that workspace needs. */
  approvalsOf(source: ItemSource | null): ApprovalsGroupedData | null;
  /** A whole read answered nothing (all-hosts scope: no workspace answered). */
  readFailed: boolean;
  /** Workspaces of the scope that did not answer both reads, with the count of those that did. */
  unread: { readonly failed: readonly MergedSource<unknown>[]; readonly ok: number; readonly total: number } | null;
  workbenchOnly?: boolean;
  /** Failed requests, responses that did not pass validation, and workspaces that did not answer. */
  unavailable: string[];
  /** Incomplete or non-actionable records reported inside a successful response. */
  statusNotices: string[];
  /** Non-null when nothing at all could be read. */
  fatal: string | null;
  /** Non-null when decisions must stay disabled, with the reason to show. In the all-hosts scope the lock is one workspace's own: `readReviewLock`. */
  lockedReason: string | null;
  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2: fail-open drift-to-RuleHost candidates. */
  rulehostEscalationCandidates?: (RulehostEscalationCandidateData & { source: ItemSource | null; lang: 'zh-CN' | 'en' })[];
  generatedAt: Date;
}

function ownerMessage(raw: string): string {
  return describeApiError(raw).text;
}

const refOf = (source: ItemSource | null): string => source?.workspaceRef ?? '';

async function readLock(read: () => Promise<ApiResponse<GovernanceExperienceSnapshot>>, t: Translate): Promise<string | null> {
  const result = await read().catch(() => null);
  if (result === null || !result.success) return t('pages.focus.workbench.permissionsUnknown');
  return result.data.readiness.ownerIdentityConfiguration === 'configured' ? null : t('pages.review.lockedIdentity');
}

/** Whether decisions may be made in ONE workspace — the lock of the workspace a card is a record of. */
export async function readReviewLock(target: ItemSource, t: Translate): Promise<string | null> {
  return readLock(() => request<GovernanceExperienceSnapshot>('/api/governance/experience', { target }, validateGovernanceExperienceSnapshot), t);
}

/** The lock of the workspace the caller views — the route's own fetcher, addressed as the page is. */
function readOwnLock(t: Translate): Promise<string | null> {
  return readLock(() => fetchGovernanceExperience(), t);
}

export async function loadReviewData(options: { t: Translate }): Promise<ReviewLoadResult> {
  const { t } = options;
  // Across the scope in the all-hosts scope, else the one workspace's own answer through the route's own fetcher.
  const [decisionsRead, approvalsRead, intentSummaryRead] = await Promise.all([
    readScoped<OwnerDecisionsData>('/api/governance/owner-decisions', validateOwnerDecisionsData, { one: fetchOwnerDecisions }),
    readScoped<ApprovalsGroupedData>('/api/approvals/grouped', validateApprovalsGrouped, { one: fetchApprovalsGrouped }),
    Promise.all((['zh-CN','en'] as const).map(async lang => ({lang, reads: await readTargets(
      '/api/intent?lang='+lang, validateIntentSummary, {one:()=>fetchIntentSummary(lang),across:true},
    )}))),
  ]);

  const unavailable: string[] = [];
  const note = (kind: 'decisions' | 'approvals', reason: string): void => {
    unavailable.push(t(`pages.today.sources.${kind}`, { reason }));
  };
  // A read that answered nothing at all (all-hosts scope: no workspace answered).
  if (decisionsRead.failure !== null) note('decisions', ownerMessage(decisionsRead.failure.message));
  if (approvalsRead.failure !== null) note('approvals', ownerMessage(approvalsRead.failure.message));
  // A workspace that did not answer is named with its reason — never counted as empty.
  for (const failed of decisionsRead.failed) note('decisions', sourceFailureText(failed, t));
  for (const failed of approvalsRead.failed) note('approvals', sourceFailureText(failed, t));

  for (const group of intentSummaryRead) for (const read of group.reads) {
    if (read.status !== 'ok' || (read.data?.ok === false && read.data.reason !== 'not_found') || read.data?.telemetry?.auditStatus === 'degraded') {
      unavailable.push((read.target?.name ?? '') + ' / Intent ('+group.lang+'): '+(read.error ?? read.data?.reason ?? (read.data?.telemetry?.auditStatus === 'degraded' ? 'audit evidence unavailable' : read.status)));
    }
  }
  const decisionsFailedWhole = decisionsRead.failure !== null;
  const approvalsFailedWhole = approvalsRead.failure !== null;

  // Every workspace either read answered for or lost, once, in the catalog's order.
  const stamps = new Map<string, ItemSource>();
  for (const answer of [...decisionsRead.answered, ...approvalsRead.answered]) {
    if (answer.source !== null && !stamps.has(answer.source.workspaceRef)) stamps.set(answer.source.workspaceRef, answer.source);
  }
  for (const failed of [...decisionsRead.failed, ...approvalsRead.failed]) {
    if (!stamps.has(failed.workspaceRef)) stamps.set(failed.workspaceRef, failed);
  }
  const own = <T>(answers: readonly WorkspaceAnswer<T>[], ref: string): T | null =>
    answers.find((answer) => refOf(answer.source) === ref)?.data ?? null;

  const items: ReviewItem[] = [];
  const statusNotices: string[] = [];
  let workbenchOnly = false;
  // `''` is a single-workspace instance (its rows carry no stamp); the rest are the workspaces, in catalog order.
  for (const ref of ['', ...stamps.keys()]) {
    const decisions = own(decisionsRead.answered, ref);
    const approvals = own(approvalsRead.answered, ref);
    const source = stamps.get(ref) ?? null;
    const ownItems = buildReviewItems(decisions?.items ?? [], approvals, source);
    items.push(...ownItems);
    if (decisions?.readIssues.some(issue => issue.reason === 'readiness_not_actionable')) {
      // A grouped detail describes only one example. Do not infer the cause or
      // claim that all omitted rules are waiting for the same thing.
      statusNotices.push(t('pages.today.rulesNotReviewable'));
    }
    if (approvals?.note?.trim() || decisions?.readIssues.some(issue => issue.reason !== 'readiness_not_actionable')) {
      statusNotices.push(t('pages.today.partial'));
    }
    workbenchOnly ||= (decisions?.items ?? []).some(decision => decision.kind === 'rulecode_decision'
      || (decision.kind === 'activation_approval' && !ownItems.some(item =>
        item.approval && decision.reviewKey === `apr:${item.approval.record.id}`
        && item.approval.record.artifactId === decision.expectedSourceArtifactId)));
  }

  const bothFailed = decisionsFailedWhole && approvalsFailedWhole;
  const failed = [...new Map(
    [...decisionsRead.failed, ...approvalsRead.failed].map((source) => [source.workspaceRef, source]),
  ).values()];
  const answeredBoth = [...stamps.keys()].filter((ref) =>
    own(decisionsRead.answered, ref) !== null && own(approvalsRead.answered, ref) !== null).length;

  let lockedReason: string | null = null;
  // The lock is one workspace's own. In the all-hosts scope there is no one
  // workspace to ask: the card asks for its own (`readReviewLock`).
  if (readScopeOf(getConsoleTargetState()).kind !== 'all') {
    lockedReason = await readOwnLock(t);
  }

  return {
    items,
    approvalsOf: (source) => own(approvalsRead.answered, refOf(source)),
    readFailed: decisionsFailedWhole || approvalsFailedWhole,
    unread: failed.length === 0 ? null : { failed, ok: answeredBoth, total: stamps.size },
    workbenchOnly,
    unavailable,
    statusNotices,
    fatal: bothFailed ? ownerMessage(decisionsRead.failure?.message ?? '') : null,
    lockedReason,
    rulehostEscalationCandidates: intentSummaryRead.flatMap(group => group.reads.flatMap(read =>
      read.status === 'ok' && read.data?.ok
        ? (read.data.rulehostEscalationCandidates ?? []).map(candidate=>({
          ...candidate,lang:group.lang, source: read.target === null ? null : {
            workspaceRef:read.target.workspaceRef,bindingRevision:read.target.bindingRevision,
            workspaceName:read.target.name,workspaceHostKinds:read.target.hostKinds,
          },
        })) : [])) ,
    generatedAt: new Date(),
  };
}
