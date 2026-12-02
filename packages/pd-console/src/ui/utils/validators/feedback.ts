/**
 * Feedback report, drafts, channel status and submit ladder.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

// PRI-613: feedback submit-ladder data shapes derive from the canonical shared
// schema contract via `import type` ONLY — a runtime import would bundle
// @sinclair/typebox into the browser (~850KB, measured; SPEC §10.5 stop
// condition). The runtime const FEEDBACK_CHANNEL_IDS lives in a separate
// dependency-free module so browser code can check channel IDs safely.
import { FEEDBACK_CHANNEL_IDS } from '../../../shared/feedback-channel-ids.js';
import type { FeedbackChannelId } from '../../../shared/feedback-channel-ids.js';
import type {
  FeedbackChannelStatus,
  FeedbackChannelsData,
  FeedbackSubmitResult,
} from '../../../shared/feedback-contract.js';
import { isBoolean, isObject, isString, readNullableString, validateArray } from './primitives.js';

export type { FeedbackChannelId, FeedbackChannelStatus, FeedbackChannelsData, FeedbackSubmitResult };

// ── Feedback validators ───────────────────────────────────────────────────────

export interface FeedbackReportData {
  id: string;
  createdAt: string;
  report: Record<string, unknown>;
}

export function validateFeedbackReport(v: unknown): FeedbackReportData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'report') || !isObject(v.report)) return null;

  return { id: v.id, createdAt: v.createdAt, report: v.report };
}

export interface FeedbackDraftSummaryData {
  id: string;
  createdAt: string;
  type: string;
  title: string;
}

export function validateFeedbackDraftsList(v: unknown): FeedbackDraftSummaryData[] | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'drafts') || !Array.isArray(v.drafts)) return null;

  return validateArray(v.drafts, (item): FeedbackDraftSummaryData | null => {
    if (!isObject(item)) return null;
    if (!Object.hasOwn(item, 'id') || !isString(item.id)) return null;
    if (!Object.hasOwn(item, 'createdAt') || !isString(item.createdAt)) return null;
    if (!Object.hasOwn(item, 'type') || !isString(item.type)) return null;
    if (!Object.hasOwn(item, 'title') || !isString(item.title)) return null;
    return { id: item.id, createdAt: item.createdAt, type: item.type, title: item.title };
  });
}

export interface FeedbackDraftEnvelopeData {
  report: Record<string, unknown>;
}

export function validateFeedbackDraftEnvelope(v: unknown): FeedbackDraftEnvelopeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'report') || !isObject(v.report)) return null;
  return { report: v.report };
}

export interface DeleteEnvelopeData {
  deleted: boolean;
}

export function validateDeleteEnvelope(v: unknown): DeleteEnvelopeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'deleted') || !isBoolean(v.deleted)) return null;
  return { deleted: v.deleted };
}

// ── Feedback submit-ladder validators (Slice 3, spec §8; PRI-613 pilot) ─────
//
// Types come from the shared schema contract (import type above). The field
// checks below are the browser-safe mirror, machine-locked to the schema by
// tests/integration/feedback-contract.test.ts — an accept/reject equivalence
// matrix over the schemas fails CI when either side drifts.

/** Legacy UI alias for the shared contract type. */
export type FeedbackChannelStatusData = FeedbackChannelStatus;
/** Legacy UI alias for the shared contract type. */
export type FeedbackSubmitResultData = FeedbackSubmitResult;

function isValidChannelStatus(item: Record<string, unknown>): FeedbackChannelStatus | null {
  if (!Object.hasOwn(item, 'id') || !isString(item.id) || !(FEEDBACK_CHANNEL_IDS as readonly string[]).includes(item.id)) return null;
  if (!Object.hasOwn(item, 'available') || !isBoolean(item.available)) return null;
  const reason = readNullableString(item, 'reason');
  const nextAction = readNullableString(item, 'nextAction');
  if (!reason.valid || !nextAction.valid) return null;
  const status: FeedbackChannelStatus = { id: item.id as FeedbackChannelId, available: item.available };
  if (reason.value !== null) status.reason = reason.value;
  if (nextAction.value !== null) status.nextAction = nextAction.value;
  return status;
}

export function validateFeedbackChannels(v: unknown): FeedbackChannelsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'channels') || !Array.isArray(v.channels)) return null;
  // Per-item leniency preserved: invalid channel entries are skipped, the
  // envelope is not rejected (legacy behavior — a bad single probe must not
  // hide the other channels).
  const channels: FeedbackChannelStatus[] = [];
  for (const item of v.channels) {
    if (!isObject(item)) continue;
    const status = isValidChannelStatus(item);
    if (status !== null) channels.push(status);
  }
  return { channels };
}

export function validateFeedbackSubmitResult(v: unknown): FeedbackSubmitResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'alreadySubmitted') || !isBoolean(v.alreadySubmitted)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const result: FeedbackSubmitResultData = {
    ok: v.ok,
    alreadySubmitted: v.alreadySubmitted,
    status: v.status,
  };
  const submittedVia = readNullableString(v, 'submittedVia');
  const trackingId = readNullableString(v, 'trackingId');
  const externalUrl = readNullableString(v, 'externalUrl');
  const nextAction = readNullableString(v, 'nextAction');
  if (!submittedVia.valid || !trackingId.valid || !externalUrl.valid || !nextAction.valid) return null;
  if (submittedVia.value !== null) result.submittedVia = submittedVia.value;
  if (trackingId.value !== null) result.trackingId = trackingId.value;
  if (externalUrl.value !== null) result.externalUrl = externalUrl.value;
  if (nextAction.value !== null) result.nextAction = nextAction.value;
  if (Object.hasOwn(v, 'writeBackFailed') && !isBoolean(v.writeBackFailed)) return null;
  if (isBoolean(v.writeBackFailed)) result.writeBackFailed = v.writeBackFailed;
  return result;
}
