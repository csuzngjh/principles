// @vitest-environment jsdom
/**
 * FocusPage tests — PRI-319 Governance Focus page
 *
 * TDD: tests written before implementation.
 * Validates:
 * - pendingReviewCount, behaviorDeviationCount, stagnationSignals render correctly
 * - degraded/missing data shows honest explanation
 * - forbidden terms never appear (Cockpit, Burn pain, drive evolution, etc.)
 * - empty states guide next steps, not "暂无数据"
 * - three-layer info structure (conclusion → why → full trajectory collapsed)
 */

import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { createElement } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { PromptCapacitySection } from "../../src/ui/pages/focus/PromptCapacitySection.js";
import type {
  PromptInjectionBudgetStatus,
  PromptInjectionTargetHostName,
} from "../../src/shared/prompt-injection-contract.js";
// PRI-940: exercise the REAL page validator (the local replicas below predate
// it and only cover legacy shapes). focus-validation.ts imports api.js as
// types only, so loading it here never pulls in React.
import {
  selectApprovalGroupDisplayTitle,
  showsUnlinkedCandidateNote,
  validateApprovalsGroupedData as validateApprovalsGroupedDataReal,
} from "../../src/ui/pages/focus/focus-validation.js";
import { approvalBudgetMessageKeys, partitionInboxForDisplay, deriveConclusionDisplay } from "../../src/ui/pages/focus/FocusPage.js";

const approvalReaderSource = fs.readFileSync(nodePath.resolve(__dirname, "../../src/ui/pages/focus/ApprovalSubjectReading.tsx"), "utf-8");
const workbenchSource = fs.readFileSync(nodePath.resolve(__dirname, "../../src/ui/pages/focus/OwnerWorkbench.tsx"), "utf-8");

// ── Mock the API module ──────────────────────────────────────────────────────

const mockFetchGovernanceQueue = vi.fn();
const mockFetchApprovalsGrouped = vi.fn();

vi.mock("../../src/ui/api.js", () => ({
  fetchGovernanceQueue: (...args: unknown[]) => mockFetchGovernanceQueue(...args),
  fetchApprovalsGrouped: (...args: unknown[]) => mockFetchApprovalsGrouped(...args),
  // PRI-629: Focus 决策区与 RuleCode 区的 API (默认成功空集,保持既有用例语义)
  fetchOwnerDecisions: vi.fn().mockResolvedValue({ success: true, data: { items: [], total: 0, generatedAt: "2026-08-30T00:00:00.000Z" } }),
  fetchAllActivations: vi.fn().mockResolvedValue({ success: true, data: { activations: [], status: "ok" } }),
}));

// PRI-1066 P1-2: the rendering assertions below mount the REAL component. The
// copy is irrelevant to reachability, so resolve keys to their defaultValue —
// that keeps the test independent of i18n bootstrap.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

afterEach(cleanup);

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Minimal valid GovernanceQueueData */
function makeQueueData(overrides?: Partial<{
  pendingReviewCount: number;
  behaviorDeviationCount: number;
  stagnationSignals: Array<{ type: "no_pain" | "never_activated"; principleId: string; daysSince: number }>;
  note?: string;
}>) {
  return {
    pendingReviewCount: 0,
    behaviorDeviationCount: 0,
    stagnationSignals: [],
    ...overrides,
  };
}

/** Minimal valid ApprovalsGroupedData */
function makeGroupedData(overrides?: Partial<{
  groups: Array<{
    principleId: string;
    principleTitle: string;
    status: "pending" | "approved" | "rejected";
    records: Array<{ id: string; artifactId: string; channel: string; createdAt: string }>;
  }>;
  generatedAt: string;
  note?: string;
}>) {
  return {
    groups: [],
    generatedAt: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * Render the FocusPage component and return its rendered HTML string.
 * Since we're in a node test environment (not jsdom), we test the data
 * transformation and rendering logic through the component's internal
 * functions rather than DOM mounting.
 *
 * For proper component tests we'd need jsdom + react testing library,
 * but the vitest config uses 'node' environment. So we test the
 * data validation/transformation logic directly and verify the
 * component can be imported without errors.
 */

// ── Data validation tests ────────────────────────────────────────────────────

describe("FocusPage: governance queue data validation", () => {
  it("validates pendingReviewCount as a non-negative number", () => {
    const data = makeQueueData({ pendingReviewCount: 3 });
    expect(typeof data.pendingReviewCount).toBe("number");
    expect(data.pendingReviewCount).toBeGreaterThanOrEqual(0);
  });

  it("validates behaviorDeviationCount as a non-negative number", () => {
    const data = makeQueueData({ behaviorDeviationCount: 2 });
    expect(typeof data.behaviorDeviationCount).toBe("number");
    expect(data.behaviorDeviationCount).toBeGreaterThanOrEqual(0);
  });

  it("validates stagnationSignals array with correct shape", () => {
    const signals = [
      { type: "never_activated" as const, principleId: "p-1", daysSince: 6 },
      { type: "no_pain" as const, principleId: "p-2", daysSince: 30 },
    ];
    const data = makeQueueData({ stagnationSignals: signals });
    expect(Array.isArray(data.stagnationSignals)).toBe(true);
    expect(data.stagnationSignals).toHaveLength(2);
    expect(data.stagnationSignals[0].type).toBe("never_activated");
    expect(data.stagnationSignals[0].daysSince).toBe(6);
  });

  it("handles empty stagnationSignals gracefully", () => {
    const data = makeQueueData({ stagnationSignals: [] });
    expect(data.stagnationSignals).toHaveLength(0);
  });
});

describe("FocusPage: approvals grouped data validation", () => {
  it("validates groups array with pending items", () => {
    const groups = [
      {
        principleId: "p-1",
        principleTitle: "修改配置前展示影响范围",
        status: "pending" as const,
        records: [
          { id: "a-1", artifactId: "art-1", channel: "prompt", createdAt: "2026-06-01T00:00:00Z" },
        ],
      },
    ];
    const data = makeGroupedData({ groups });
    expect(data.groups).toHaveLength(1);
    expect(data.groups[0].status).toBe("pending");
    expect(data.groups[0].principleTitle).toBe("修改配置前展示影响范围");
  });

  it("filters to only pending groups for the review queue", () => {
    const groups = [
      {
        principleId: "p-1",
        principleTitle: "待审查原则",
        status: "pending" as const,
        records: [
          { id: "a-1", artifactId: "art-1", channel: "prompt", createdAt: "2026-06-01T00:00:00Z" },
        ],
      },
      {
        principleId: "p-2",
        principleTitle: "已批准原则",
        status: "approved" as const,
        records: [
          { id: "a-2", artifactId: "art-2", channel: "prompt", createdAt: "2026-06-01T00:00:00Z" },
        ],
      },
    ];
    const data = makeGroupedData({ groups });
    const pendingGroups = data.groups.filter((g) => g.status === "pending");
    expect(pendingGroups).toHaveLength(1);
    expect(pendingGroups[0].principleId).toBe("p-1");
  });
});

// ── Unknown data safety tests (H section / ERR-001/005/013) ──────────────────

// Import the actual validators for direct testing
// We re-implement them here to test the logic without importing the React component
// (which requires jsdom). The validators in FocusPage.tsx must match these exactly.

const VALID_STAGNATION_TYPES = new Set(["no_pain", "never_activated"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStagnationSignal(raw: unknown): { type: "no_pain" | "never_activated"; principleId: string; daysSince: number } | null {
  if (!isRecord(raw)) return null;
  if (!Object.hasOwn(raw, "type") || !Object.hasOwn(raw, "principleId") || !Object.hasOwn(raw, "daysSince")) return null;
  const { type, principleId, daysSince } = raw;
  if (typeof type !== "string" || !VALID_STAGNATION_TYPES.has(type) || typeof principleId !== "string" || principleId.length === 0 || typeof daysSince !== "number" || daysSince < 0) return null;
  return { type: type as "no_pain" | "never_activated", principleId, daysSince };
}

function validateGovernanceQueueData(raw: unknown): { pendingReviewCount: number; behaviorDeviationCount: number; stagnationSignals: unknown[]; note?: string } | null {
  if (!isRecord(raw)) return null;
  if (!Object.hasOwn(raw, "pendingReviewCount") || !Object.hasOwn(raw, "behaviorDeviationCount") || !Object.hasOwn(raw, "stagnationSignals")) return null;
  const { pendingReviewCount, behaviorDeviationCount, stagnationSignals } = raw;
  if (typeof pendingReviewCount !== "number" || pendingReviewCount < 0 || typeof behaviorDeviationCount !== "number" || behaviorDeviationCount < 0 || !Array.isArray(stagnationSignals)) return null;
  // Fail loud: any invalid signal rejects the entire payload (ERR-009)
  const signals: unknown[] = [];
  for (const s of stagnationSignals) {
    const validated = validateStagnationSignal(s);
    if (validated === null) return null;
    signals.push(validated);
  }
  return { pendingReviewCount, behaviorDeviationCount, stagnationSignals: signals, note: Object.hasOwn(raw, "note") && typeof raw.note === "string" ? raw.note : undefined };
}

function validateApprovalGroup(raw: unknown): { principleId: string; principleTitle: string; status: string; records: unknown[] } | null {
  if (!isRecord(raw)) return null;
  if (!Object.hasOwn(raw, "principleId") || !Object.hasOwn(raw, "principleTitle") || !Object.hasOwn(raw, "status") || !Object.hasOwn(raw, "records")) return null;
  const { principleId, principleTitle, status, records } = raw;
  if (typeof principleId !== "string" || typeof principleTitle !== "string" || typeof status !== "string" || !["pending", "approved", "rejected"].includes(status) || !Array.isArray(records)) return null;
  // Fail loud: any invalid record rejects the entire group (ERR-009)
  const validRecords: unknown[] = [];
  for (const r of records) {
    if (!isRecord(r)) return null;
    if (!Object.hasOwn(r, "id") || !Object.hasOwn(r, "artifactId") || !Object.hasOwn(r, "channel") || !Object.hasOwn(r, "createdAt") || typeof r.id !== "string" || typeof r.artifactId !== "string" || typeof r.channel !== "string" || typeof r.createdAt !== "string") return null;
    validRecords.push(r);
  }
  return { principleId, principleTitle, status, records: validRecords };
}

function validateApprovalsGroupedData(raw: unknown): { groups: unknown[]; generatedAt: string; note?: string } | null {
  if (!isRecord(raw)) return null;
  if (!Object.hasOwn(raw, "groups") || !Object.hasOwn(raw, "generatedAt")) return null;
  const { groups, generatedAt } = raw;
  if (!Array.isArray(groups) || typeof generatedAt !== "string") return null;
  // Fail loud: any invalid group rejects the entire payload (ERR-009)
  const validatedGroups: unknown[] = [];
  for (const g of groups) {
    const validated = validateApprovalGroup(g);
    if (validated === null) return null;
    validatedGroups.push(validated);
  }
  return { groups: validatedGroups, generatedAt, note: Object.hasOwn(raw, "note") && typeof raw.note === "string" ? raw.note : undefined };
}

describe("FocusPage: isRecord guard", () => {
  it("rejects null", () => expect(isRecord(null)).toBe(false));
  it("rejects undefined", () => expect(isRecord(undefined)).toBe(false));
  it("rejects string", () => expect(isRecord("hello")).toBe(false));
  it("rejects number", () => expect(isRecord(42)).toBe(false));
  it("rejects boolean", () => expect(isRecord(true)).toBe(false));
  it("rejects array", () => expect(isRecord([1, 2, 3])).toBe(false));
  it("accepts plain object", () => expect(isRecord({ a: 1 })).toBe(true));
  it("accepts Object.create(null)", () => expect(isRecord(Object.create(null))).toBe(true));
});

describe("FocusPage: validateStagnationSignal edge cases", () => {
  it("rejects null", () => expect(validateStagnationSignal(null)).toBeNull());
  it("rejects array", () => expect(validateStagnationSignal([1, 2])).toBeNull());
  it("rejects missing fields", () => expect(validateStagnationSignal({ type: "no_pain" })).toBeNull());
  it("rejects wrong field name (typo)", () => expect(validateStagnationSignal({ type: "no_pain", principleId: "p-1", daySince: 5 })).toBeNull());
  it("rejects invalid type value", () => expect(validateStagnationSignal({ type: "invalid", principleId: "p-1", daysSince: 5 })).toBeNull());
  it("rejects empty principleId", () => expect(validateStagnationSignal({ type: "no_pain", principleId: "", daysSince: 5 })).toBeNull());
  it("rejects negative daysSince", () => expect(validateStagnationSignal({ type: "no_pain", principleId: "p-1", daysSince: -1 })).toBeNull());
  it("rejects string daysSince", () => expect(validateStagnationSignal({ type: "no_pain", principleId: "p-1", daysSince: "5" })).toBeNull());
  it("rejects inherited property (toString)", () => {
    const obj = Object.create({ type: "no_pain" });
    obj.principleId = "p-1";
    obj.daysSince = 5;
    // type is inherited, Object.hasOwn should reject
    expect(validateStagnationSignal(obj)).toBeNull();
  });
  it("accepts valid signal", () => {
    const result = validateStagnationSignal({ type: "never_activated", principleId: "p-1", daysSince: 6 });
    expect(result).toEqual({ type: "never_activated", principleId: "p-1", daysSince: 6 });
  });
});

describe("FocusPage: validateGovernanceQueueData edge cases", () => {
  it("rejects null", () => expect(validateGovernanceQueueData(null)).toBeNull());
  it("rejects array", () => expect(validateGovernanceQueueData([])).toBeNull());
  it("rejects string pendingReviewCount", () => expect(validateGovernanceQueueData({ pendingReviewCount: "3", behaviorDeviationCount: 0, stagnationSignals: [] })).toBeNull());
  it("rejects negative pendingReviewCount", () => expect(validateGovernanceQueueData({ pendingReviewCount: -1, behaviorDeviationCount: 0, stagnationSignals: [] })).toBeNull());
  it("rejects missing stagnationSignals", () => expect(validateGovernanceQueueData({ pendingReviewCount: 0, behaviorDeviationCount: 0 })).toBeNull());
  it("rejects non-array stagnationSignals", () => expect(validateGovernanceQueueData({ pendingReviewCount: 0, behaviorDeviationCount: 0, stagnationSignals: {} })).toBeNull());
  it("rejects invalid signals in array (fail loud)", () => {
    const raw = { pendingReviewCount: 2, behaviorDeviationCount: 1, stagnationSignals: [
      { type: "no_pain", principleId: "p-1", daysSince: 5 },
      { type: "bad_type", principleId: "p-2", daysSince: 3 },
    ]};
    const result = validateGovernanceQueueData(raw);
    // Any invalid signal rejects the entire payload
    expect(result).toBeNull();
  });
  it("accepts valid data with optional note", () => {
    const raw = { pendingReviewCount: 1, behaviorDeviationCount: 2, stagnationSignals: [], note: "test" };
    const result = validateGovernanceQueueData(raw);
    expect(result).not.toBeNull();
    expect(result!.note).toBe("test");
  });
  it("ignores non-string note", () => {
    const raw = { pendingReviewCount: 0, behaviorDeviationCount: 0, stagnationSignals: [], note: 42 };
    const result = validateGovernanceQueueData(raw);
    expect(result).not.toBeNull();
    expect(result!.note).toBeUndefined();
  });
});

describe("FocusPage: validateApprovalGroup edge cases", () => {
  it("rejects null", () => expect(validateApprovalGroup(null)).toBeNull());
  it("rejects missing records", () => expect(validateApprovalGroup({ principleId: "p-1", principleTitle: "Test", status: "pending" })).toBeNull());
  it("rejects invalid status", () => expect(validateApprovalGroup({ principleId: "p-1", principleTitle: "Test", status: "unknown", records: [] })).toBeNull());
  it("rejects non-array records", () => expect(validateApprovalGroup({ principleId: "p-1", principleTitle: "Test", status: "pending", records: "not-array" })).toBeNull());
  it("rejects records missing required fields (fail loud)", () => {
    const raw = { principleId: "p-1", principleTitle: "Test", status: "pending", records: [
      { id: "a-1", artifactId: "art-1", channel: "prompt", createdAt: "2026-01-01" },
      { id: "a-2" }, // missing fields
    ]};
    const result = validateApprovalGroup(raw);
    // Any invalid record rejects the entire group
    expect(result).toBeNull();
  });
  it("rejects record with inherited property (fail loud)", () => {
    const rec = Object.create({ id: "inherited" });
    rec.artifactId = "art-1";
    rec.channel = "prompt";
    rec.createdAt = "2026-01-01";
    const raw = { principleId: "p-1", principleTitle: "Test", status: "pending", records: [rec] };
    const result = validateApprovalGroup(raw);
    // Inherited id is not own, so the record is invalid → entire group rejected
    expect(result).toBeNull();
  });
});

describe("FocusPage: validateApprovalsGroupedData edge cases", () => {
  it("rejects null", () => expect(validateApprovalsGroupedData(null)).toBeNull());
  it("rejects missing generatedAt", () => expect(validateApprovalsGroupedData({ groups: [] })).toBeNull());
  it("rejects non-string generatedAt", () => expect(validateApprovalsGroupedData({ groups: [], generatedAt: 123 })).toBeNull());
  it("rejects invalid groups (fail loud)", () => {
    const raw = { groups: [
      { principleId: "p-1", principleTitle: "Valid", status: "pending", records: [] },
      { principleId: 42, principleTitle: "Bad", status: "pending", records: [] }, // non-string principleId
    ], generatedAt: "2026-01-01" };
    const result = validateApprovalsGroupedData(raw);
    // Any invalid group rejects the entire payload
    expect(result).toBeNull();
  });
  it("accepts valid data with optional note", () => {
    const raw = { groups: [], generatedAt: "2026-01-01", note: "test" };
    const result = validateApprovalsGroupedData(raw);
    expect(result).not.toBeNull();
    expect(result!.note).toBe("test");
  });
});

describe("FocusPage: artifactUnavailable validator contract (PRI-940)", () => {
  // Real leak (2026-10-06, live 2.2.0): a pending approval pinned to a
  // superseded scribe artifact rendered the machine id `unlinked:<artifactId>`
  // as the card title. The page validator must carry the server's structured
  // artifactUnavailable flag through so the UI can degrade honestly (rc-9)
  // instead of rendering a machine id or going silently blank.
  const machineIdGroup = {
    principleId: "unlinked:pi-art-scribe-x_prompt_3",
    principleTitle: "unlinked:pi-art-scribe-x_prompt_3",
    status: "pending",
    records: [
      { id: "a-1", artifactId: "pi-art-scribe-x_prompt_3", channel: "prompt", createdAt: "2026-09-28T02:48:31.208Z", status: "pending" },
    ],
  };

  it("absent artifactUnavailable stays undefined — healthy cards unchanged", () => {
    const result = validateApprovalsGroupedDataReal({ groups: [machineIdGroup], generatedAt: "2026-01-01" });
    expect(result).not.toBeNull();
    expect(result!.groups[0]?.artifactUnavailable).toBeUndefined();
  });

  it("true survives validation so the card can degrade visibly", () => {
    const result = validateApprovalsGroupedDataReal({
      groups: [{ ...machineIdGroup, artifactUnavailable: true }],
      generatedAt: "2026-01-01",
    });
    expect(result).not.toBeNull();
    expect(result!.groups[0]?.artifactUnavailable).toBe(true);
  });

  it("present-but-wrong type fails loud (ERR-009)", () => {
    const result = validateApprovalsGroupedDataReal({
      groups: [{ ...machineIdGroup, artifactUnavailable: "yes" }],
      generatedAt: "2026-01-01",
    });
    expect(result).toBeNull();
  });

  it("title selection never returns the machine id for an unavailable artifact (negative control: fails against the pre-fix chain)", () => {
    expect(
      selectApprovalGroupDisplayTitle({
        candidateDescription: undefined,
        principleTitle: "unlinked:pi-art-scribe-x_prompt_3",
        artifactUnavailable: true,
      }),
    ).toBeUndefined();
  });

  it("title selection still prefers the human-readable description", () => {
    const description = "「我未找到」不等于「它不存在」：下达否定性断言前必须先以权威来源核验全集。";
    expect(
      selectApprovalGroupDisplayTitle({
        candidateDescription: description,
        principleTitle: "some ledger text",
        artifactUnavailable: undefined,
      }),
    ).toBe(description);
  });
});

describe("FocusPage: unlinked machine-id title (PRI-941)", () => {
  // PRI-940 (#1922) closed the "pinned artifact is missing" path. A second path
  // stays open: the artifact row EXISTS, so artifactUnavailable is never set,
  // but it yields no description and lineage cannot be resolved, so the grouping
  // key degrades to `unlinked:<artifactId>` and the selector fell through to the
  // machine id as the Owner-visible title.
  // (Same shape the PRI-940 cr8 case seeds: content_json = '{}'.)
  const unlinkedGroupWithoutTitle = {
    candidateDescription: undefined,
    principleTitle: "unlinked:pi-art-scribe-x_prompt_3",
    artifactUnavailable: undefined,
  };

  it("treats only the synthesized grouping key as untitled", () => {
    // The bare "unlinked" sentinel is written by a different model
    // (ActivationsConsoleModel) and surfaces on a different page; widening this
    // rule to cover it would change that page's visible text, so it stays out.
    expect(selectApprovalGroupDisplayTitle({ ...unlinkedGroupWithoutTitle, principleTitle: "unlinked" }))
      .toBe("unlinked");
  });

  it("title selection declines the machine id when the artifact row exists (negative control: fails against the pre-fix chain)", () => {
    expect(selectApprovalGroupDisplayTitle(unlinkedGroupWithoutTitle)).toBeUndefined();
  });

  it("title selection still returns a real ledger title", () => {
    expect(
      selectApprovalGroupDisplayTitle({
        ...unlinkedGroupWithoutTitle,
        principleTitle: "先核验全集，再下否定性断言",
      }),
    ).toBe("先核验全集，再下否定性断言");
  });

  it("untitled is explained, never silent (rc-9) — the unlinked note shows when the artifact row exists", () => {
    expect(showsUnlinkedCandidateNote(unlinkedGroupWithoutTitle)).toBe(true);
  });

  it("a candidate that did get a title is never warned about (negative control: fails against the first fix)", () => {
    // Lineage can be unresolved while the artifact content still yields a
    // readable description. The card then shows that description as its title,
    // so the "no principle name" note would contradict it.
    const titledDespiteUnlinked = {
      ...unlinkedGroupWithoutTitle,
      candidateDescription: "先核验全集，再下否定性断言",
    };
    expect(selectApprovalGroupDisplayTitle(titledDespiteUnlinked))
      .toBe("先核验全集，再下否定性断言");
    expect(showsUnlinkedCandidateNote(titledDespiteUnlinked)).toBe(false);
  });

  it("the two degradation notes are mutually exclusive — artifactUnavailable keeps its own copy", () => {
    expect(showsUnlinkedCandidateNote({ ...unlinkedGroupWithoutTitle, artifactUnavailable: true })).toBe(false);
  });

  it("healthy group shows no degradation note", () => {
    expect(
      showsUnlinkedCandidateNote({
        candidateDescription: "有内容的候选",
        principleTitle: "先核验全集，再下否定性断言",
        artifactUnavailable: undefined,
      }),
    ).toBe(false);
  });
});

// ── PRI-941: the note arm's wiring, asserted the way this suite can ─────────
// No jsdom here, but the suite already pins render sites by reading the page
// source (PRI-889/PRI-787 above, PRI-447 in approval-edit-action.test.ts). The
// selector unit tests above stay green even if the page stops calling the
// helper or misspells the copy key, so those two facts get their own assertions.

describe("FocusPage: unlinked note wiring contract (PRI-941)", () => {
  it("renders the note through the derived flag, not a one-off condition", () => {
    const src = fs.readFileSync(
      nodePath.resolve(__dirname, "../../src/ui/pages/focus/FocusPage.tsx"), "utf-8");
    expect(src).toContain("sourceUnlinked={showsUnlinkedCandidateNote(group)}");
    expect(approvalReaderSource).toContain("{sourceUnlinked && <p role=\"alert\"");
  });

  it("resolves the note copy through a key that exists in both languages", () => {
    const src = fs.readFileSync(
      nodePath.resolve(__dirname, "../../src/ui/pages/focus/FocusPage.tsx"), "utf-8");
    expect(src).toContain("<ApprovalSubjectReading");
    expect(approvalReaderSource).toContain("t('pages.focus.workbench.sourceUnlinked')");
    for (const file of ["../../src/ui/i18n/en.json", "../../src/ui/i18n/zh-CN.json"]) {
      const workbench = getOwnRecord(loadFocusI18n(file), "workbench");
      const value = workbench && getOwnString(workbench, "sourceUnlinked");
      expect(typeof value, file).toBe("string");
      expect((value ?? "").length, file).toBeGreaterThan(10);
    }
  });

  it("renders the title only through the display rule, never the grouping key", () => {
    const src = fs.readFileSync(
      nodePath.resolve(__dirname, "../../src/ui/pages/focus/FocusPage.tsx"), "utf-8");
    // Regression guard for the render site, not a pre-fix negative control: the
    // leak itself was inside the selector (see the control above, which does go
    // red against origin/main). A direct `group.principleTitle` render here
    // would bypass that rule entirely and put `unlinked:pi-art-…` back on the
    // card, so this pins that the title comes from the selector only.
    expect(src).not.toMatch(/\{\s*group\.principleTitle\s*\}/);
    // 004 retains the safe title selector and renders its bounded title through
    // the workbench; the selected object's exact body lives in its reader.
    expect(src).toContain("splitReadingTitleBody(selectApprovalGroupDisplayTitle(group)");
    expect(workbenchSource).toContain("{item.title}");
  });
});

// ── Forbidden terms test ─────────────────────────────────────────────────────

// Type guard helpers for untrusted JSON (replaces `as` bypasses — ERR-001/005)
// Note: isRecord is already defined above (line 157)

function getOwnRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return isRecord(val) ? val : undefined;
}

function getOwnString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "string" ? val : undefined;
}

function requireJson(path: string): Record<string, unknown> {
  // fs read instead of require(path): a dynamic require with a variable path
  // trips the command-injection scanner; readFileSync + JSON.parse is
  // equivalent for JSON documents. Relative paths anchor to THIS file's
  // directory, matching the old require() resolution (cwd-independent).
  const resolved = nodePath.isAbsolute(path) ? path : nodePath.join(__dirname, path);
  const raw: unknown = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  if (!isRecord(raw)) throw new Error(`Expected JSON object at ${path}`);
  return raw;
}

function loadFocusI18n(langFile: string): Record<string, unknown> {
  const root = requireJson(langFile);
  const pages = getOwnRecord(root, "pages");
  if (!pages) return {};
  return getOwnRecord(pages, "focus") ?? {};
}

describe("FocusPage: forbidden terms never appear", () => {
  const forbiddenTerms = [
    "Cockpit",
    "Burn pain",
    "drive evolution",
    "自动优化",
    "一键进化",
    "永不犯错",
    "彻底解决",
    "智能修复",
    "AI 替你决定",
    "Optimize",
    "Auto Fix",
    "Evolve",
    "暂无数据",
  ];

  // Read real i18n files so the test catches production regressions
  const enFocusCopy = loadFocusI18n("../../src/ui/i18n/en.json");
  const zhFocusCopy = loadFocusI18n("../../src/ui/i18n/zh-CN.json");

  it("English i18n focus keys exist and contain no forbidden terms", () => {
    const entries = Object.entries(enFocusCopy);
    expect(entries.length, "should have focus i18n keys").toBeGreaterThan(0);
    for (const [key, value] of entries) {
      if (typeof value !== "string") continue;
      for (const term of forbiddenTerms) {
        expect(value, `en.pages.focus.${key} should not contain "${term}"`).not.toContain(term);
      }
    }
  });

  it("Chinese i18n focus keys exist and contain no forbidden terms", () => {
    const entries = Object.entries(zhFocusCopy);
    expect(entries.length, "should have focus i18n keys").toBeGreaterThan(0);
    for (const [key, value] of entries) {
      if (typeof value !== "string") continue;
      for (const term of forbiddenTerms) {
        expect(value, `zh.pages.focus.${key} should not contain "${term}"`).not.toContain(term);
      }
    }
  });

  it("empty states guide next steps, not '暂无数据'", () => {
    const emptyKeys = ["emptyPending", "emptyDeviation", "emptySignals"];
    for (const key of emptyKeys) {
      const value = getOwnString(zhFocusCopy, key);
      expect(value, `zh.pages.focus.${key} should be a string`).toBeDefined();
      expect(value, `zh.pages.focus.${key} should not contain "暂无数据"`).not.toContain("暂无数据");
      expect((value ?? "").length, `zh.pages.focus.${key} should have guidance text`).toBeGreaterThan(10);
    }
  });

  it("English i18n focus keys contain no Chinese characters", () => {
    const cjkPattern = /[\u4e00-\u9fff\u3400-\u4dbf]/;
    const entries = Object.entries(enFocusCopy);
    for (const [key, value] of entries) {
      if (typeof value !== "string") continue;
      expect(value, `en.pages.focus.${key} should not contain Chinese characters`).not.toMatch(cjkPattern);
    }
  });

  it("evidenceSummary does not duplicate count", () => {
    // evidenceSummary should use {{count}} interpolation, not output the number separately
    const enValue = getOwnString(enFocusCopy, "evidenceSummary");
    const zhValue = getOwnString(zhFocusCopy, "evidenceSummary");
    expect(typeof enValue).toBe("string");
    expect(typeof zhValue).toBe("string");
    // Should contain exactly one {{count}} placeholder
    expect((enValue ?? "").match(/\{\{count\}\}/g)).toHaveLength(1);
    expect((zhValue ?? "").match(/\{\{count\}\}/g)).toHaveLength(1);
  });
});

// ── Component import test ────────────────────────────────────────────────────

describe("FocusPage: component can be imported", () => {
  it("imports FocusPage without error", async () => {
    const mod = await import("../../src/ui/pages/focus/FocusPage.js");
    expect(mod.FocusPage).toBeDefined();
    expect(typeof mod.FocusPage).toBe("function");
  });
});

describe("FocusPage: approval failures remain actionable", () => {
  it("preserves the backend reason instead of reporting only a failed count", async () => {
    const { summarizeDecisionResults } = await import("../../src/ui/pages/focus/FocusPage.js");
    expect(summarizeDecisionResults([
      { success: false, error: "Approval was rolled back. Reason: rejected_validation_failed" },
    ])).toEqual({
      allSucceeded: false,
      failedCount: 1,
      failureReason: "Approval was rolled back. Reason: rejected_validation_failed",
      successWarnings: [],
    });
  });

  it("PRI-890: collects non-fatal server warnings from successful decisions", async () => {
    const { summarizeDecisionResults } = await import("../../src/ui/pages/focus/FocusPage.js");
    expect(summarizeDecisionResults([
      { success: true, warning: "injection_budget_excluded: the activation is committed but the prompt injection budget (2000c, FIFO by activated_at) is already filled" },
      { success: true },
    ]).successWarnings).toEqual([
      "injection_budget_excluded: the activation is committed but the prompt injection budget (2000c, FIFO by activated_at) is already filled",
    ]);
  });
});

// ── PRI-889: 部署审批决策路径（PendingReviewCard 接线）─────────────────────

describe("FocusPage: PRI-889 decision surface selection", () => {
  it("drops activation_approval items from OwnerDecisionCard list when grouped data is available (PendingReviewCard takes over)", async () => {
    const { selectDecisionSurfaceItems } = await import("../../src/ui/pages/focus/FocusPage.js");
    const items = [
      { kind: "rollout_review", reviewKey: "a" },
      { kind: "activation_approval", reviewKey: "b" },
      { kind: "activation_approval", reviewKey: "c" },
      { kind: "evaluator_review", reviewKey: "d" },
    ];
    const selected = selectDecisionSurfaceItems(items, true);
    expect(selected.map((item) => item.reviewKey)).toEqual(["a", "d"]);
  });

  it("keeps activation_approval items when grouped data is unavailable — decisions never silently disappear (rc-9)", async () => {
    const { selectDecisionSurfaceItems } = await import("../../src/ui/pages/focus/FocusPage.js");
    const items = [
      { kind: "rollout_review", reviewKey: "a" },
      { kind: "activation_approval", reviewKey: "b" },
    ];
    const selected = selectDecisionSurfaceItems(items, false);
    expect(selected.map((item) => item.reviewKey)).toEqual(["a", "b"]);
  });

  it("does not mutate the input list", async () => {
    const { selectDecisionSurfaceItems } = await import("../../src/ui/pages/focus/FocusPage.js");
    const items = [{ kind: "activation_approval", reviewKey: "b" }];
    selectDecisionSurfaceItems(items, true);
    expect(items).toHaveLength(1);
  });
});

describe("FocusPage: PRI-889 per-object approval reader wiring contract", () => {
  const focusSrc = fs.readFileSync(
    nodePath.resolve(__dirname, "../../src/ui/pages/focus/FocusPage.tsx"), "utf-8");

  it("connects one guarded reader per pending approval object", () => {
    // PRI-768 v6-01: the Wave-7 component previously had no render site —
    // Owners had no clickable approve path in the browser.
    expect(focusSrc).toContain("pendingGroups.flatMap");
    expect(focusSrc).toContain("group.records.filter(record => record.status === 'pending')");
    expect(focusSrc).toContain("<ApprovalSubjectReading");
    expect(focusSrc).toContain("approvalId={record.id}");
    expect(focusSrc).toContain("artifactId={record.artifactId}");
    expect(focusSrc).toContain("channel={record.channel}");
    expect(focusSrc).not.toContain("<PendingReviewCard");
  });

  it("the approval reader respects the PRI-787 governance lock with a visible reason (rc-9)", () => {
    // The quiet route adds a conservative fallback after the same lock. See
    // today-review.spec.ts for the visible lock and actual actions in all readers.
    expect(focusSrc).toMatch(/lockedReason=\{ownerActionsLockedReason\s*\?\?/);
    expect(approvalReaderSource).toContain('{lockedReason && <p role="alert"');
    expect(approvalReaderSource).toContain("readOnly ? lockedReason ??");
    const submitGuard = approvalReaderSource.match(/async function submit[^\n]*\n\s*if \((.*)\) return;/)?.[1];
    expect(submitGuard).toMatch(/\blockedReason\b/);
    expect(submitGuard).toContain("review.approval.status !== 'pending'");
    // Approval, rejection and replacement stay locked; the form also uses the guarded submit.
    const gated = approvalReaderSource.match(/disabled=\{[^}]*Boolean\(lockedReason\)[^}]*\}/g) ?? [];
    expect(gated.length).toBe(3);
    expect(approvalReaderSource).toContain("void submit(mode)");
  });
});

// ── PRI-332: Zero state clarity tests ─────────────────────────────────────────

describe("FocusPage: PRI-332 zero state clarity", () => {
  const enFocus = loadFocusI18n("../../src/ui/i18n/en.json");
  const zhFocus = loadFocusI18n("../../src/ui/i18n/zh-CN.json");

  it("zeroStateHealthy key exists in both languages", () => {
    const en = getOwnString(enFocus, "zeroStateHealthy");
    const zh = getOwnString(zhFocus, "zeroStateHealthy");
    expect(typeof en).toBe("string");
    expect(typeof zh).toBe("string");
    expect((en ?? "").length).toBeGreaterThan(10);
    expect((zh ?? "").length).toBeGreaterThan(5);
  });

  it("zeroStateDbMissing key exists in both languages", () => {
    expect(typeof getOwnString(enFocus, "zeroStateDbMissing")).toBe("string");
    expect(typeof getOwnString(zhFocus, "zeroStateDbMissing")).toBe("string");
  });

  it("zeroStateHealthy does not claim PD is broken or inactive", () => {
    const en = getOwnString(enFocus, "zeroStateHealthy") ?? "";
    const zh = getOwnString(zhFocus, "zeroStateHealthy") ?? "";
    // Should not contain misleading terms
    expect(en).not.toMatch(/broken|error|not working|disabled/i);
    expect(zh).not.toMatch(/\u6545\u969c|\u9519\u8bef|\u505c\u6b62/);
    // Should mention that PD has checked things
    expect(en).toMatch(/checked|check/i);
    expect(zh).toMatch(/\u68c0\u67e5/);
  });
});

// ── SPEC-PD-UIUX-001 R2: Focus reading order + inbox/action-card dedup ──────

describe("SPEC-PD-UIUX-001 R2: partitionInboxForDisplay display semantics", () => {
  type InboxItem = { principleId: string; inbox: { group: string; attention: string } };
  const mk = (principleId: string, group: string, attention = "individual"): InboxItem => ({
    principleId,
    inbox: { group, attention },
  });

  function mkInbox(overrides?: Partial<{
    decision: InboxItem[];
    blocked: InboxItem[];
    recovery: InboxItem[];
  }>) {
    return {
      groups: {
        decision: overrides?.decision ?? [],
        blocked: overrides?.blocked ?? [],
        recovery: overrides?.recovery ?? [],
      },
      historicalUnknown: { count: 0 },
    };
  }

  it("does not duplicate decision objects that already have an action card (match by principleId)", () => {
    const inbox = mkInbox({ decision: [mk("p-1", "decision"), mk("p-2", "decision")] });
    const partition = partitionInboxForDisplay(inbox, new Set(["p-1"]));
    expect(partition.unmatchedDecisions.map((i) => i.principleId)).toEqual(["p-2"]);
  });

  it("preserves unlinked decision objects — hiding for visual tidiness is forbidden", () => {
    const inbox = mkInbox({ decision: [mk("p-orphan", "decision")] });
    const partition = partitionInboxForDisplay(inbox, new Set(["p-other"]));
    expect(partition.unmatchedDecisions).toHaveLength(1);
    expect(partition.pendingTotal).toBe(1);
  });

  it("counts pending as decision + individual blocked + recovery (aggregate blocked excluded)", () => {
    const inbox = mkInbox({
      decision: [mk("p-1", "decision"), mk("p-2", "decision")],
      blocked: [mk("p-3", "blocked", "individual"), mk("p-4", "blocked", "aggregate")],
      recovery: [mk("p-5", "recovery")],
    });
    const partition = partitionInboxForDisplay(inbox, new Set(["p-1"]));
    // 2 decision + 1 individual blocked + 1 recovery = 4; the aggregate blocked
    // item is surfaced separately, not as an individual todo.
    expect(partition.pendingTotal).toBe(4);
    expect(partition.blockedIndividual.map((i) => i.principleId)).toEqual(["p-3"]);
    expect(partition.blockedAggregate.map((i) => i.principleId)).toEqual(["p-4"]);
  });

  it("covers the inbox display item exactly once when its principle has an action card", () => {
    // Review round: renamed to match what is actually asserted. The partition
    // hides the inbox SUMMARY entry for a principle whose action card is on
    // screen; the action cards themselves (keyed by reviewKey / group key,
    // possibly several for one principle) are outside this function and are
    // never merged by it — see the e2e card-count assertions for the surface.
    const inbox = mkInbox({ decision: [mk("p-1", "decision")] });
    const partition = partitionInboxForDisplay(inbox, new Set(["p-1"]));
    expect(partition.unmatchedDecisions).toHaveLength(0);
  });

  it("empty inbox partitions to zero pending and no items", () => {
    const partition = partitionInboxForDisplay(mkInbox(), new Set());
    expect(partition.pendingTotal).toBe(0);
    expect(partition.unmatchedDecisions).toHaveLength(0);
    expect(partition.blockedIndividual).toHaveLength(0);
    expect(partition.blockedAggregate).toHaveLength(0);
    expect(partition.recovery).toHaveLength(0);
  });
});

// Owner review round 2: the conclusion headline must (S1) consume the
// inbox `degraded` contract and never claim the system is clear when the
// inbox answer cannot back that claim.
describe("SPEC-PD-UIUX-001 R2 (review round 2): deriveConclusionDisplay", () => {
  function mkInbox(overrides?: Partial<{
    decisionCount: number;
    degraded: { reason: string; nextAction: string };
  }>) {
    const inbox: { groups: { decision: unknown[] }; degraded?: { reason: string; nextAction: string } } = {
      groups: { decision: Array.from({ length: overrides?.decisionCount ?? 0 }, () => ({})) },
    };
    if (overrides?.degraded) inbox.degraded = overrides.degraded;
    return inbox;
  }

  it("a healthy inbox payload reports ok", () => {
    const d = deriveConclusionDisplay({ ownerInbox: mkInbox({ decisionCount: 1 }), ownerInboxError: null });
    expect(d.mode).toBe("ok");
    expect(d.degraded).toBeUndefined();
  });

  // ── S1: the validated `degraded` contract is consumed, never swallowed ───

  it("HTTP-success inbox with degraded field carries reason + nextAction", () => {
    const degraded = { reason: "principle ledger unavailable", nextAction: "检查原则账本文件。" };
    const d = deriveConclusionDisplay({ ownerInbox: mkInbox({ degraded }), ownerInboxError: null });
    expect(d.mode).toBe("degraded");
    expect(d.degraded).toEqual(degraded);
  });

  // ── unavailable (feature_disabled / load failure) ────────────────────────

  it("feature-disabled inbox (null, no error) reports unavailable", () => {
    const d = deriveConclusionDisplay({ ownerInbox: null, ownerInboxError: null });
    expect(d.mode).toBe("unavailable");
  });

  it("inbox load failure reports unavailable", () => {
    const d = deriveConclusionDisplay({ ownerInbox: null, ownerInboxError: "boom" });
    expect(d.mode).toBe("unavailable");
  });
});

describe("SPEC-PD-UIUX-001 R2: Focus page reading order contract", () => {
  const src = fs.readFileSync(
    nodePath.join(__dirname, "../../src/ui/pages/focus/FocusPage.tsx"),
    "utf-8",
  );

  it("renders the conclusion strip before any object lists", () => {
    const conclusion = src.indexOf('data-testid="focus-conclusion"');
    const decisions = src.indexOf('data-testid="owner-decisions-section"');
    const attention = src.indexOf('data-testid="owner-attention-section"');
    expect(conclusion).toBeGreaterThan(-1);
    expect(decisions).toBeGreaterThan(conclusion);
    expect(attention).toBeGreaterThan(decisions);
  });

  it("labels work item counts and keeps decisions and attention visible when locked", () => {
    expect(src).toContain('data-testid="focus-conclusion-counts"');
    expect(src).toContain("const ownerWorkCount = workItems.length + reuseQueueState.count;");
    expect(src).toContain("count: ownerWorkCount");
    expect(src).toContain("<OwnerWorkbench items={workItems}");
    expect(src).toContain("sourcesUncertain");
    expect(src).toContain("ownerActionsLockedReason");
    expect(src).toContain('data-testid="owner-attention-section"');
    // Lock reason shows once, centrally, with a settings entry.
    expect(src).toContain('data-testid="focus-conclusion-lock"');
  });

  it("keeps the daily reflection card on Today, not in the decision workspace", () => {
    // Product contract (console reading restore): the daily thought belongs to
    // Today's reading surface. The Focus decision workspace must not repeat it.
    const todaySrc = fs.readFileSync(
      nodePath.join(__dirname, "../../src/ui/pages/today/TodayPage.tsx"),
      "utf-8",
    );
    expect(src).not.toContain("<DailyThoughtCard />");
    expect(todaySrc).toContain("<DailyThoughtCard />");
  });

  it("keeps the PRI-889 degradation guarantee for grouped-data failures", () => {
    // selectDecisionSurfaceItems must remain the decision-surface authority —
    // R2 reordering must not weaken the rc-9 fallback.
    expect(src).toMatch(/export function selectDecisionSurfaceItems/);
    expect(src).toContain("selectDecisionSurfaceItems(ownerDecisionItems, groupedAvailable)");
  });
});

// ── PRI-1017: budget observation → Focus surface contract ────────────────────
// The console now forecasts under the runtime's most recent OBSERVATION. The
// payload shape is covered by prompt-capacity-validators.test.ts; this suite
// pins what the Owner is actually shown. PRI-1066 moved the capacity section
// into its own component, so the reachability guarantees are asserted by
// MOUNTING it (jsdom), not by grepping the page source.
describe("FocusPage: PRI-1017 budget observation rendering contract", () => {
  const focusSrc = fs.readFileSync(
    nodePath.resolve(__dirname, "../../src/ui/pages/focus/FocusPage.tsx"), "utf-8");
  const capacitySrc = fs.readFileSync(
    nodePath.resolve(__dirname, "../../src/ui/pages/focus/PromptCapacitySection.tsx"), "utf-8");
  const enFocus = loadFocusI18n("../../src/ui/i18n/en.json");
  const zhFocus = loadFocusI18n("../../src/ui/i18n/zh-CN.json");
  /** Unconfirmed (the default `abstraction_layer_v1` OFF state) with rotation only. */
  const unconfirmedStatus: PromptInjectionBudgetStatus = {
    budget: 4000,
    usedChars: 3080,
    truncated: true,
    capacityStatus: "unconfirmed",
    perHost: [
      { hostKind: "openclaw", route: "legacy_trim", usedChars: 3080, truncated: true, budget: 4000 },
      { hostKind: "codex", route: "shared_render", usedChars: 3899, truncated: true, budget: 4000 },
      { hostKind: "workbuddy", route: "shared_render", usedChars: 3899, truncated: true, budget: 4000 },
    ],
  };
  const starvedStatus: PromptInjectionBudgetStatus = {
    budget: 4000,
    usedChars: 0,
    truncated: true,
    capacityStatus: "unconfirmed",
    perHost: [
      { hostKind: "openclaw", route: "legacy_trim", usedChars: 3080, truncated: true, budget: 4000 },
      { hostKind: "codex", route: "shared_render", usedChars: 0, truncated: true, budget: 4000 },
    ],
  };
  // This file is `.ts` (the vitest include only matches `.test.ts`), so mount
  // the component with createElement instead of JSX.
  function renderSection(
    promptInjection: PromptInjectionBudgetStatus,
    onChangeHost: (host: PromptInjectionTargetHostName | null) => void = () => {},
    promptTargetHost: PromptInjectionTargetHostName | null = null,
  ) {
    return render(createElement(PromptCapacitySection, { promptInjection, promptTargetHost, onChangeHost }));
  }
  const allReasonCodes = [
    "host_capacity_absent",
    "host_capacity_source_untrusted",
    "host_capacity_invalid_value",
    "catalog_unavailable",
    "model_identity_absent",
    "catalog_no_exact_match",
    "catalog_no_match_for_model_id",
    "catalog_ambiguous_model_id",
    "catalog_provider_absent",
    "catalog_metadata_invalid",
    "runtime_budget_observation_stale",
  ];

  it("never renders the numeric queue badge on an unconfirmed route (no first-host impersonation)", () => {
    expect(approvalBudgetMessageKeys(undefined, {})).toBeUndefined();
    expect(approvalBudgetMessageKeys(unconfirmedStatus, { fitsPromptBudget: true })).toBeUndefined();
    expect(approvalBudgetMessageKeys(starvedStatus, {})).toBeUndefined();
    expect(approvalBudgetMessageKeys({ ...unconfirmedStatus, truncated: false, capacityStatus: "confirmed" }, {})).toBeUndefined();
    expect(focusSrc).toContain("approvalBudgetMessageKeys(injection, group)");
    expect(focusSrc).toContain("{...budgetMessages(group)}");
    expect(focusSrc).toContain("promptInjection={groupedData?.promptInjection}");
    expect(approvalReaderSource).toContain("{budgetNotice && channel === 'prompt'");
  });

  it("uses the same five confirmed capacity meanings in both full and compact readings", () => {
    const confirmed = { ...unconfirmedStatus, capacityStatus: "confirmed" as const };
    const rotating = { ...confirmed, productionRotation: "rotates" as const };
    expect(approvalBudgetMessageKeys(rotating, { fitsPromptBudget: true, promptBudgetTierFit: "model_dependent" }))
      .toEqual(["approveQueueBadgeRotationModelDependent", "capacityModelDependent"]);
    expect(approvalBudgetMessageKeys(rotating, { fitsPromptBudget: true }))
      .toEqual(["approveQueueBadgeRotation", "capacityRotates"]);
    expect(approvalBudgetMessageKeys(rotating, { fitsPromptBudget: false }))
      .toEqual(["approveQueueBadgeOversized", "capacityOversized"]);
    expect(approvalBudgetMessageKeys({ ...confirmed, productionRotation: "does_not_rotate" }, {}))
      .toEqual(["approveQueueBadge", "capacityFull"]);
    expect(approvalBudgetMessageKeys({ ...confirmed, productionRotation: "unknown" }, {}))
      .toEqual(["approveQueueBadgeRotationUnknown", "capacityUnknown"]);
  });

  it("an observation-backed budget is labelled as a PAST observation, with source + window", () => {
    expect(approvalReaderSource).toContain("t('pages.focus.promptBudgetObservedNote'");
    expect(approvalReaderSource).toContain("pages.focus.workbench.budgetBasis");
    for (const focus of [enFocus, zhFocus]) {
      const note = getOwnString(focus, "promptBudgetObservedNote") ?? "";
      expect(note).toContain("{{source}}");
      expect(note).toContain("{{window}}");
      expect(note).toContain("{{observedAt}}");
    }
  });

  it("a confirmed claim is only rendered with a window present (never '0 tokens')", () => {
    expect(approvalReaderSource).toMatch(/promptInjection\.budgetCapacityStatus === ['"]confirmed['"] && promptInjection\.budgetContextWindowTokens !== undefined/);
    expect(approvalReaderSource).not.toContain("promptInjection.budgetContextWindowTokens ?? 0");
    expect(focusSrc).not.toContain("promptInjection.budgetContextWindowTokens ?? 0");
    expect(capacitySrc).not.toContain("promptInjection.budgetContextWindowTokens ?? 0");
  });

  it("per-host lists render each host's OWN budget, observation and reason", () => {
    expect(capacitySrc).toContain("budget: entry.budget ?? promptInjection.budget");
    expect(capacitySrc).toContain('data-testid={`prompt-capacity-perhost-reason-${entry.hostKind}`}');
    for (const focus of [enFocus, zhFocus]) {
      const reasons = getOwnRecord(focus, "budgetFallbackReason");
      expect(reasons).toBeDefined();
      for (const code of allReasonCodes) {
        const copy = reasons === undefined ? undefined : getOwnString(reasons, code);
        expect(typeof copy, code).toBe("string");
        expect((copy ?? "").length, code).toBeGreaterThan(2);
      }
    }
  });

  // PRI-1066: the banner was a standing nag — every Focus load (no state
  // change) listed three "（已满）" lines. `truncated` is the NORMAL rotation
  // state, so it can never be the trigger; only a host that cannot fit even
  // one principle (zero chars injected while candidates exist) is a real,
  // actionable starvation.
  it("PRI-1066: the capacity banner appears only when a host is genuinely starved", () => {
    renderSection(unconfirmedStatus);
    expect(screen.queryByTestId("prompt-capacity-unconfirmed-banner")).toBeNull();

    cleanup();
    renderSection(starvedStatus);
    expect(screen.getByTestId("prompt-capacity-unconfirmed-banner")).toBeTruthy();
    // Rotation must NOT be a trigger (the pre-PRI-1066 nag).
    expect(capacitySrc).not.toContain("const fullHosts = perHost.filter((entry) => entry.truncated);");
  });

  // PRI-1066 P1-2: the old assertion grepped `data-testid={`prompt-capacity-pick-${host}`}`
  // out of the page source, so it stayed green while the picker was in fact
  // unreachable: two early returns (`starvedHosts.length === 0`) fired BEFORE
  // it in the default `abstraction_layer_v1` OFF state, and the approval route
  // answers 422 without a chosen host. Mount the real component and click.
  it("PRI-1066: the host picker is reachable and clickable when the route is unconfirmed and no host is starved", () => {
    const onChangeHost = vi.fn();
    renderSection(unconfirmedStatus, onChangeHost);
    expect(screen.queryByTestId("prompt-capacity-unconfirmed-banner")).toBeNull();
    expect(screen.getByTestId("prompt-capacity-host-picker")).toBeTruthy();
    fireEvent.click(screen.getByTestId("prompt-capacity-pick-openclaw"));
    expect(onChangeHost).toHaveBeenCalledWith("openclaw");
  });

  it("PRI-1066: a genuinely starved host shows ONE summary line, opt-in details, and keeps the picker", () => {
    renderSection(starvedStatus);
    expect(screen.getAllByTestId("prompt-capacity-summary")).toHaveLength(1);
    expect(screen.getByTestId("prompt-capacity-details-toggle")).toBeTruthy();
    expect(screen.getByTestId("prompt-capacity-pick-codex")).toBeTruthy();
    for (const focus of [enFocus, zhFocus]) {
      expect(getOwnString(focus, "promptCapacityStarved") ?? "").toContain("{{count}}");
      expect(getOwnString(focus, "promptCapacityDetails") ?? "").not.toBe("");
      expect(getOwnString(focus, "promptCapacityPickHint") ?? "").not.toBe("");
      // The rotation-nag copy must be gone from both locales.
      expect(getOwnString(focus, "promptCapacityAllFull")).toBeUndefined();
      expect(getOwnString(focus, "promptCapacitySomeFull")).toBeUndefined();
    }
  });

  it("PRI-1066: a confirmed route renders neither the picker nor the starvation banner", () => {
    renderSection({ ...unconfirmedStatus, capacityStatus: "confirmed", hostKind: "openclaw" });
    expect(screen.queryByTestId("prompt-capacity-host-picker")).toBeNull();
    expect(screen.queryByTestId("prompt-capacity-unconfirmed-banner")).toBeNull();
  });

  it("PRI-1066: per-host truncation never renders as a permanent 「已满」", () => {
    // PRI-1137 final review (P1-3): per-host truncation wording follows THAT
    // host's own rotation state (entry.rotation), never the blended headline;
    // a rotating host queues the entries that did not fit for later turns,
    // while a non-rotating host may say "not all entered".
    expect(capacitySrc).toContain('entry.rotation === "rotates"');
    expect(capacitySrc).toContain('t("pages.focus.promptCapacityPerHostRotating")');
    for (const focus of [enFocus, zhFocus]) {
      expect(getOwnString(focus, "promptCapacityPerHostFull") ?? "").not.toContain("已满");
      expect(getOwnString(focus, "promptCapacityPerHostFull") ?? "").not.toContain("full");
      const rotating = getOwnString(focus, "promptCapacityPerHostRotating") ?? "";
      expect(rotating.length).toBeGreaterThan(10);
    }
  });

  it("P1-3: a confirmed route with NO bound host still shows per-host facts as a labelled reference view", () => {
    // After the route unification a multi-host workspace is CONFIRMED (one
    // shared route) with no hostKind — the pre-fix gate (unconfirmed-only)
    // hid the per-host facts exactly when they became most relevant.
    const referenceViewStatus: PromptInjectionBudgetStatus = {
      budget: 4000,
      usedChars: 3080,
      truncated: true,
      capacityStatus: "confirmed",
      route: "shared_render",
      productionRotation: "unknown",
      perHost: [
        { hostKind: "openclaw", route: "shared_render", usedChars: 3080, truncated: true, budget: 4000, rotation: "rotates" },
        { hostKind: "codex", route: "shared_render", usedChars: 3899, truncated: true, budget: 3899, rotation: "does_not_rotate" },
        { hostKind: "workbuddy", route: "shared_render", usedChars: 3899, truncated: true, budget: 3899, rotation: "does_not_rotate" },
      ],
    };
    renderSection(referenceViewStatus);
    // Panel visible, picker and starvation banner absent.
    expect(screen.getByTestId("prompt-capacity-perhost-panel")).toBeTruthy();
    expect(screen.getByTestId("prompt-capacity-reference-note")).toBeTruthy();
    expect(screen.queryByTestId("prompt-capacity-host-picker")).toBeNull();
    expect(screen.queryByTestId("prompt-capacity-unconfirmed-banner")).toBeNull();
    // Each host shows ITS OWN rotation state (P1-3.5).
    expect(screen.getByTestId("prompt-capacity-perhost-rotation-openclaw").textContent).toContain(
      getOwnString(zhFocus, "promptCapacityPerHostRotationRotates") ?? "轮转",
    );
    expect(screen.getByTestId("prompt-capacity-perhost-rotation-codex").textContent).not.toEqual(
      screen.getByTestId("prompt-capacity-perhost-rotation-openclaw").textContent,
    );
    cleanup();
    // A BOUND single-host workspace keeps the simple page: no panel, no picker.
    renderSection({ ...referenceViewStatus, hostKind: "openclaw", productionRotation: "rotates" });
    expect(screen.queryByTestId("prompt-capacity-perhost-panel")).toBeNull();
    expect(screen.queryByTestId("prompt-capacity-host-picker")).toBeNull();
  });

  it("P1-3: an unconfirmed route that is NOT starved still exposes the per-host panel (facts, not a nag)", () => {
    renderSection(unconfirmedStatus);
    // No starvation banner (no usedChars===0 host), but the facts are shown.
    expect(screen.queryByTestId("prompt-capacity-unconfirmed-banner")).toBeNull();
    expect(screen.getByTestId("prompt-capacity-perhost-panel")).toBeTruthy();
    expect(screen.getByTestId("prompt-capacity-host-picker")).toBeTruthy();
  });

  it("the fallback copy carries the bounded reason and, when available, the observation time", () => {
    // A usable runtime observation that is itself a fallback is NOT "console
    // not bound to the runtime model" — the console did use that observation.
    expect(approvalReaderSource).toContain("t('pages.focus.promptBudgetFallbackObservedNote'");
    for (const focus of [enFocus, zhFocus]) {
      expect(getOwnString(focus, "promptBudgetFallbackNote") ?? "").toContain("{{reason}}");
      expect(getOwnString(focus, "promptBudgetFallbackNote") ?? "").not.toContain("{{observed}}");
      expect(getOwnString(focus, "promptBudgetFallbackReasonSuffix") ?? "").toContain("{{code}}");
      expect(getOwnString(focus, "promptBudgetFallbackObservedSuffix") ?? "").toContain("{{observedAt}}");
      const observedNote = getOwnString(focus, "promptBudgetFallbackObservedNote") ?? "";
      expect(observedNote).toContain("{{reason}}");
      expect(observedNote).toContain("{{observedAt}}");
    }
  });
});
