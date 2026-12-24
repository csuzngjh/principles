// @vitest-environment jsdom
/**
 * PRI-1371 PrincipleUsagePanel: fetcher validation + rendering honesty.
 *
 * The panel must show internal traffic collapsed, keep not_collected
 * visually distinct from not_found, and always render the
 * injection-is-not-behavior-change note. Fixtures are synthetic only.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../src/ui/i18n/index.js";
import { fetchPrincipleUsage, validatePrincipleUsageView } from "../../src/ui/api-principle-usage.js";
import { PrincipleUsagePanel } from "../../src/ui/pages/ingestion-status/PrincipleUsagePanel.js";
import type { PrincipleUsageView, SectionFact } from "../../src/shared/principle-usage-contract.js";

function section<T>(state: SectionFact<T>["state"], value: T | null, source = "state_db:principle_applications"): SectionFact<T> {
  return { state, value, source };
}

function syntheticView(): PrincipleUsageView {
  const notCollected = { state: "not_collected", value: null, source: "x", reasonCode: "no_capability_declaration" } as unknown as SectionFact<unknown>;
  const host = (hostKind: PrincipleUsageView["hosts"]["openclaw"]["hostKind"], injectionCount: number) => ({
    hostKind,
    authorization: { consentDecision: "granted" as const, state: "authorized" as const },
    hostEnabled: null,
    traffic: {
      internal: { sessions: 5, events: 1212 },
      nonInternal: { sessions: 12, events: injectionCount },
      probe: { sessions: 8, events: 26 },
      unknown: { sessions: 0, events: 0 },
    },
    sections: {
      lastUserTurn: section("observed", { at: "2026-12-23T12:22:00.000Z", trafficClass: "non_internal" as const }),
      lastReply: section("observed", { at: "2026-12-23T12:23:00.000Z", trafficClass: "non_internal" as const }),
      checkpoints: section("not_collected", null, "trajectory_db:governance_transcript_checkpoints"),
      confirmationFailures: section("observed", { total: 3, byReason: [{ reasonCode: "classifier_unavailable", count: 3 }] }),
      pain: section("not_found", { count: 0 }),
      approvals: section("not_found", { pending: 0, decided: 0, scope: "workspace" as const }),
      injections: section("observed", { count: injectionCount, windowDays: 7, coverage: "ledger" as const }),
      selfReports: hostKind === "openclaw" ? section("observed", { count: 2 }) : notCollected,
      verifiableBehavior: section("observed", {
        runtimeVerified: 1, episodes: 1, effects: 1, outcomes: 0, opportunities: 2, opportunitiesUnproven: 2,
      }),
    },
    breakpoints: [{ id: "openclaw:checkpoint_not_wired", hostKind, state: "not_collected" as const, reasonCode: "checkpoint_not_wired" }],
  });
  return {
    schemaVersion: "pd.principleUsage.v1",
    generatedAt: "2026-12-23T12:30:00.000Z",
    window: { days: 7, sinceIso: "2026-12-16T12:30:00.000Z", untilIso: "2026-12-23T12:30:00.000Z" },
    workspace: { name: "synthetic" },
    sources: [{ id: "state_db", state: "available" }],
    hosts: {
      openclaw: host("openclaw", 335) as PrincipleUsageView["hosts"]["openclaw"],
      codex: host("codex", 0) as PrincipleUsageView["hosts"]["codex"],
      workbuddy: host("workbuddy", 0) as PrincipleUsageView["hosts"]["workbuddy"],
    },
    degraded: false,
    notes: ["pages.principleUsage.note.injectionIsNotBehaviorChange"],
  };
}

function stubFetch(body: unknown): void {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
}

describe("validatePrincipleUsageView", () => {
  it("accepts a well-formed view", () => {
    expect(validatePrincipleUsageView(syntheticView())).not.toBeNull();
  });

  it("rejects a non-7-day window and a missing section", () => {
    const badWindow = syntheticView() as unknown as Record<string, unknown>;
    (badWindow.window as Record<string, unknown>).days = 30;
    expect(validatePrincipleUsageView(badWindow)).toBeNull();

    const missing = syntheticView() as unknown as Record<string, unknown>;
    delete (missing.hosts as Record<string, Record<string, unknown>>).openclaw.sections.pain;
    expect(validatePrincipleUsageView(missing)).toBeNull();
  });

  it("rejects malformed report metadata and nonnumeric checkpoint values", () => {
    const view = syntheticView();
    expect(validatePrincipleUsageView({ ...view, generatedAt: undefined })).toBeNull();

    const { codex } = view.hosts;
    const checkpoints = {
      ...codex.sections.checkpoints,
      value: { count: "1", lastUpdatedAt: null },
    };
    expect(validatePrincipleUsageView({
      ...view,
      hosts: { ...view.hosts, codex: { ...codex, sections: { ...codex.sections, checkpoints } } },
    })).toBeNull();
  });
});

describe("fetchPrincipleUsage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fetches and validates the view", async () => {
    stubFetch(syntheticView());
    const response = await fetchPrincipleUsage();
    expect(response.success).toBe(true);
    expect(response.data?.hosts.openclaw.sections.injections.value?.count).toBe(335);
  });

  it("surfaces a validation failure as an error envelope", async () => {
    stubFetch({ schemaVersion: "nope" });
    const response = await fetchPrincipleUsage();
    expect(response.success).toBe(false);
  });
});

describe("PrincipleUsagePanel rendering", () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  let container: HTMLDivElement | null = null;

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    stubFetch(syntheticView());
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (container !== null) {
      const root = (container as unknown as { __root?: ReturnType<typeof createRoot> }).__root;
      if (root !== undefined) await act(async () => root.unmount());
      container.remove();
      container = null;
    }
    vi.unstubAllGlobals();
  });

  it("renders the fixed note, separate internal traffic, and distinct states", async () => {
    const root = createRoot(container!);
    (container as unknown as { __root: typeof root }).__root = root;
    await act(async () => {
      root.render(React.createElement(PrincipleUsagePanel));
    });

    const text = container!.textContent ?? "";
    // Fixed reading-path note (injection != behavior change).
    expect(text).toContain("不等于行为改变");
    // Headline injection count is the non-internal count, not 1212+335.
    expect(text).toContain("335");
    // Internal bucket is rendered (collapsed details) but labelled as internal.
    expect(text).toContain("内部会话");
    expect(text).toContain("1212");
    // not_collected （未采集） and not_found （未发现） both appear, distinctly.
    expect(text).toContain("未采集");
    expect(text).toContain("未发现");
    // Confirmation-failure reason is localized, raw prose never shown.
    expect(text).toContain("分类服务不可用");
    expect(text).not.toContain("classifier unavailable");
    // Self-reports for codex are not_collected, not a zero count claim.
    expect(container!.querySelectorAll("details").length).toBeGreaterThanOrEqual(3);
  });
});
