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
  HostUsageSections,
  PrincipleUsageHostKind,
  PrincipleUsageView,
  SectionState,
} from "../shared/principle-usage-contract.js";

const HOSTS: readonly PrincipleUsageHostKind[] = ["openclaw", "codex", "workbuddy"];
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

function isOneOf(value: unknown, choices: readonly string[]): boolean {
  return choices.some(choice => value === choice);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function hasCounts(value: Record<string, unknown>, ...fields: string[]): boolean {
  return fields.every(field => typeof value[field] === "number");
}

function isLastTurn(value: Record<string, unknown>): boolean {
  return typeof value.at === "string" && isOneOf(value.trafficClass, ["internal", "probe", "non_internal", "unknown"]);
}

const SECTION_CHECKS = {
  lastUserTurn: isLastTurn,
  lastReply: isLastTurn,
  checkpoints: value => hasCounts(value, "count") && (typeof value.lastUpdatedAt === "string" || value.lastUpdatedAt === null),
  confirmationFailures: value => hasCounts(value, "total") && Array.isArray(value.byReason)
    && value.byReason.every((entry: unknown) => isRecord(entry) && typeof entry.reasonCode === "string" && hasCounts(entry, "count")),
  pain: value => hasCounts(value, "count"),
  approvals: value => hasCounts(value, "pending", "decided") && value.scope === "workspace",
  injections: value => hasCounts(value, "count", "windowDays") && isOneOf(value.coverage, ["ledger", "event_log", "mixed"])
    && (value.truncated === undefined || typeof value.truncated === "boolean"),
  selfReports: value => hasCounts(value, "count"),
  verifiableBehavior: value => hasCounts(value, "runtimeVerified", "episodes", "effects", "outcomes", "opportunities", "opportunitiesUnproven"),
} satisfies Record<keyof HostUsageSections, (value: Record<string, unknown>) => boolean>;

function isSectionFact(value: unknown, check: (value: Record<string, unknown>) => boolean): boolean {
  if (!isRecord(value) || !isOneOf(value.state, SECTION_STATES) || typeof value.source !== "string") return false;
  if (!optionalString(value.reasonCode) || !optionalString(value.nextActionCode)) return false;
  if (value.truncated !== undefined && typeof value.truncated !== "boolean") return false;
  return Object.hasOwn(value, "value") && (value.value === null || (isRecord(value.value) && check(value.value)));
}

function isHostBlock(value: unknown, host: PrincipleUsageHostKind): value is HostUsageBlock {
  if (!isRecord(value) || value.hostKind !== host) return false;
  if (value.hostEnabled !== null && typeof value.hostEnabled !== "boolean") return false;
  const { authorization, traffic, sections, breakpoints } = value;
  if (!isRecord(authorization) || !isOneOf(authorization.state, ["authorized", "blocked"])
    || !isOneOf(authorization.consentDecision, ["granted", "revoked", "not_present", "unreadable"])
    || !optionalString(authorization.reasonCode)) return false;
  if (!isRecord(traffic)) return false;
  for (const key of ["internal", "nonInternal", "probe", "unknown"]) {
    const bucket = traffic[key];
    if (!isRecord(bucket) || !hasCounts(bucket, "sessions", "events")) return false;
  }
  if (!isRecord(sections)) return false;
  for (const [key, check] of Object.entries(SECTION_CHECKS)) {
    if (!isSectionFact(sections[key], check)) return false;
  }
  return Array.isArray(breakpoints) && breakpoints.every((entry: unknown) => isRecord(entry)
    && typeof entry.id === "string" && entry.hostKind === host && isOneOf(entry.state, SECTION_STATES)
    && typeof entry.reasonCode === "string" && optionalString(entry.nextActionCode));
}

function isPrincipleUsageView(value: unknown): value is PrincipleUsageView {
  if (!isRecord(value) || value.schemaVersion !== "pd.principleUsage.v1" || typeof value.generatedAt !== "string") return false;
  if (!isRecord(value.window) || value.window.days !== 7
    || typeof value.window.sinceIso !== "string" || typeof value.window.untilIso !== "string") return false;
  if (!isRecord(value.workspace) || typeof value.workspace.name !== "string") return false;
  if (!Array.isArray(value.sources) || !value.sources.every((entry: unknown) => isRecord(entry)
    && isOneOf(entry.id, ["state_db", "trajectory_db", "event_logs", "consent_ledger"])
    && isOneOf(entry.state, ["available", "absent", "unreadable"])
    && optionalString(entry.reasonCode) && optionalString(entry.nextActionCode))) return false;
  if (!isRecord(value.hosts)) return false;
  for (const host of HOSTS) {
    if (!isHostBlock(value.hosts[host], host)) return false;
  }
  return typeof value.degraded === "boolean" && optionalString(value.degradationReason)
    && Array.isArray(value.notes) && value.notes.every((note: unknown) => typeof note === "string");
}

export function validatePrincipleUsageView(value: unknown): PrincipleUsageView | null {
  return isPrincipleUsageView(value) ? value : null;
}

export function fetchPrincipleUsage(): Promise<ApiResponse<PrincipleUsageView>> {
  return request<PrincipleUsageView>("/api/ingestion/principle-usage", undefined, validatePrincipleUsageView);
}
