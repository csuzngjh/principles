/**
 * The daily review queue — ONE ordered list built from the two existing
 * read surfaces the console already had:
 *
 * - owner decisions  (`/api/governance/owner-decisions`)
 * - pending approvals (`/api/approvals/grouped`)
 *
 * This module is presentation-only. It does not create a second source of
 * truth: the queue is derived on every visit from those responses, and the
 * server stays authoritative about what is still pending.
 *
 * REVIEW_SESSION_SPEC §2.2: today's items come first (oldest first), then the
 * items left over from earlier days (oldest first). Nothing is persisted here.
 */
import type {
  ApprovalsGroupedData,
  ApprovalGroupData,
  ApprovalGroupRecordData,
  OwnerDecisionItemData,
} from '../../utils/validators.js';
import type { ItemSource } from '../../utils/console-target.js';

export type ReviewItemKind = 'decision' | 'approval';

export interface ReviewApprovalItem {
  group: ApprovalGroupData;
  record: ApprovalGroupRecordData;
}

export interface ReviewItem {
  /** Route key: `d:<reviewKey>` or `a:<approvalId>`, preceded by the workspace the record is its own. */
  id: string;
  kind: ReviewItemKind;
  title: string;
  createdAt: string;
  /** The workspace this item is a record of — `null` on a single-workspace instance. */
  source: ItemSource | null;
  decision?: OwnerDecisionItemData;
  approval?: ReviewApprovalItem;
}

/**
 * The route key of one record of one workspace. Two workspaces may hold the
 * same record id (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §9.1), so on an
 * aggregate instance the workspace leads: a session's "handled" set, a link
 * and a card must all name the one record, never its namesake.
 */
export function reviewRouteId(base: string, source: ItemSource | null): string {
  return source === null ? base : `${source.workspaceRef}.${base}`;
}

export function decisionRouteId(reviewKey: string, source: ItemSource | null): string {
  return reviewRouteId(`d:${reviewKey}`, source);
}

export function approvalRouteId(approvalId: string, source: ItemSource | null): string {
  return reviewRouteId(`a:${approvalId}`, source);
}

function byCreatedAt(a: ReviewItem, b: ReviewItem): number {
  const left = new Date(a.createdAt).getTime();
  const right = new Date(b.createdAt).getTime();
  if (Number.isNaN(left) && Number.isNaN(right)) return 0;
  if (Number.isNaN(left)) return 1;
  if (Number.isNaN(right)) return -1;
  return left - right;
}

/**
 * Build the queue of ONE workspace. Approvals whose principle is already
 * represented by a decision card are skipped: the same fact must not be judged
 * twice in one session (SPEC-PD-UIUX-001 R2). The pairing is per workspace
 * on purpose: a decision and an approval are the same fact only inside the
 * workspace that holds both.
 */
export function buildReviewItems(
  decisions: readonly OwnerDecisionItemData[],
  approvals: ApprovalsGroupedData | null,
  source: ItemSource | null,
): ReviewItem[] {
  const items: ReviewItem[] = [];
  const groups = (approvals?.groups ?? []).filter((group) => group.status === 'pending');
  const approvalPrinciples = new Set(groups.map((group) => group.principleId));

  for (const decision of decisions) {
    // Deployment approvals are judged through the approval group, which carries
    // the candidate wording this card needs. The decision projection is a thin
    // duplicate of the same fact (single truth, one card).
    if (decision.kind === 'activation_approval') continue;
    // RuleCode shadow promotion has its own promote/reject-after-shadow
    // contract on the workbench; it is not a two-button daily decision.
    if (decision.kind === 'rulecode_decision') continue;
    if (decision.principleId !== undefined && approvalPrinciples.has(decision.principleId)) continue;
    items.push({
      id: decisionRouteId(decision.reviewKey, source),
      kind: 'decision',
      title: decision.title,
      createdAt: decision.createdAt,
      source,
      decision,
    });
  }
  for (const group of groups) {
    for (const record of group.records) {
      if (record.status !== 'pending') continue;
      items.push({
        id: approvalRouteId(record.id, source),
        kind: 'approval',
        title: group.candidateDescription ?? group.principleTitle,
        createdAt: record.createdAt,
        source,
        approval: { group, record },
      });
    }
  }
  return items.sort(byCreatedAt);
}

/** Local midnight for "today", used to split today's items from leftovers. */
export function startOfLocalDay(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

export function isToday(iso: string, now: Date = new Date()): boolean {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return false;
  return date.getTime() >= startOfLocalDay(now).getTime();
}

export interface ReviewQueue {
  today: ReviewItem[];
  leftover: ReviewItem[];
  /** Today first, then leftovers — the order the session walks in. */
  ordered: ReviewItem[];
}

export function splitReviewQueue(items: readonly ReviewItem[], now: Date = new Date()): ReviewQueue {
  const today = items.filter((item) => isToday(item.createdAt, now));
  const leftover = items.filter((item) => !isToday(item.createdAt, now));
  return { today, leftover, ordered: [...today, ...leftover] };
}

export function findReviewItem(items: readonly ReviewItem[], id: string): ReviewItem | undefined {
  return items.find((item) => item.id === id);
}

// Router state only identifies a daily reading session. This is not
// evidence, a review guard or authorization to make a decision.
export function isTodayReview(state: unknown, id: string): boolean {
  return !!state && typeof state === 'object' && Object.hasOwn(state, 'todayReviewId')
    && 'todayReviewId' in state && state.todayReviewId === id;
}

// Prompts opened without a verified preview must re-read the exact approval
// in the workbench. Keep the existing card route for other daily decisions.
export function reviewItemPath(item: ReviewItem | undefined): string {
  if (!item) return '/focus';
  const record = item.approval?.record;
  if (record?.channel !== 'prompt') return '/review/' + encodeURIComponent(item.id);
  // The workbench views one workspace: the link names it, so the card is read
  // where the record is, not in whichever workspace is picked.
  const workspace = item.source === null ? '' : '&workspaceRef=' + encodeURIComponent(item.source.workspaceRef);
  return '/workbench?review=' + encodeURIComponent('approval:' + record.id) + workspace;
}

/** Whole days an item has been waiting; 0 when the timestamp is unreadable. */
export function daysWaiting(iso: string, now: Date = new Date()): number {
  const created = new Date(iso);
  if (Number.isNaN(created.getTime())) return 0;
  const diff = startOfLocalDay(now).getTime() - startOfLocalDay(created).getTime();
  return Math.max(0, Math.floor(diff / 86_400_000));
}
