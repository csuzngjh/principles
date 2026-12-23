/**
 * Client for GET /api/ingestion/principle-usage (PRI-1371).
 *
 * The validator is deliberately structural and strict about the honesty
 * invariants: the fixed 7-day window, the three-host roster, and a
 * `state` on every one of the nine sections. A payload that cannot prove
 * those is rejected (ApiResponse error envelope) rather than rendered as
 * a plausible-looking zero.
 */
import { request } from "./api-client.js";
import type { ApiResponse } from "../types.js";
import type {
  HostUsageBlock,
  PrincipleUsageHostKind,
  PrincipleUsageView,
  SectionState,
} from "../shared/principle-usage-contract.js";

const HOSTS: readonly PrincipleUsageHostKind[] = ["openclaw", "codex", "workbuddy"];
const SECTION_KEYS = [
  "lastUserTurn",
  "lastReply",
  "checkpoints",
  "confirmationFailures",
  "pain",
  "approvals",
  "injections",
  "selfReports",
  "verifiableBehavior",
] as const;
const SECTION_STATES: readonly SectionState[] = [
  "observed",
  "not_found",
  "not_collected",
  "unreadable",
  "absent",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSectionFact(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!SECTION_STATES.includes(value.state as SectionState)) return false;
  if (typeof value.source !== "string") return false;
  if (!Object.hasOwn(value, "value")) return false;
  if (value.value !== null && !isRecord(value.value)) return false;
  return true;
}

function isTrafficBucket(value: unknown): boolean {
  return isRecord(value) && typeof value.sessions === "number" && typeof value.events === "number";
}

function isHostBlock(value: unknown): value is HostUsageBlock {
  if (!isRecord(value)) return false;
  if (!isRecord(value.authorization)) return false;
  if (!isRecord(value.traffic)) return false;
  for (const key of ["internal", "nonInternal", "probe", "unknown"] as const) {
    if (!isTrafficBucket(value.traffic[key])) return false;
  }
  if (!isRecord(value.sections)) return false;
  for (const key of SECTION_KEYS) {
    if (!isSectionFact(value.sections[key])) return false;
  }
  if (!Array.isArray(value.breakpoints)) return false;
  return true;
}

export function validatePrincipleUsageView(value: unknown): PrincipleUsageView | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== "pd.principleUsage.v1") return null;
  if (!isRecord(value.window) || value.window.days !== 7) return null;
  if (!isRecord(value.hosts)) return null;
  for (const host of HOSTS) {
    if (!isHostBlock(value.hosts[host])) return null;
  }
  if (typeof value.degraded !== "boolean") return null;
  if (!Array.isArray(value.notes)) return null;
  return value as unknown as PrincipleUsageView;
}

export function fetchPrincipleUsage(): Promise<ApiResponse<PrincipleUsageView>> {
  return request<PrincipleUsageView>("/api/ingestion/principle-usage", undefined, validatePrincipleUsageView);
}
