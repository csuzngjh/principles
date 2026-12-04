// PRI-447: exercise the live transport client and retain the Detail authorization projection guard.
import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("approval edit API client (PRI-447)", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal(
      "sessionStorage",
      {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      } as Storage,
    );
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exports editApproval from api.js", async () => {
    const api = await import("../../src/ui/api.js");
    expect(typeof api.editApproval).toBe("function");
  });

  it("posts to /api/approvals/:id/edit with newArtifactId and editReason", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          approvalId: "apr-1",
          artifactId: "art-v2",
          channel: "prompt",
          riskLevel: "low",
          status: "pending",
          requestedAt: "2026-06-22T00:00:00Z",
        },
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const { editApproval } = await import("../../src/ui/api.js");
    const result = await editApproval("apr-1", "art-v2", "Refined wording");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.artifactId).toBe("art-v2");

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledPath, calledInit] = mockFetch.mock.calls[0];
    expect(calledPath).toBe("/api/approvals/apr-1/edit");
    expect(calledInit?.method).toBe("POST");
    const body = JSON.parse(calledInit?.body as string);
    expect(body.newArtifactId).toBe("art-v2");
    expect(body.editReason).toBe("Refined wording");
  });

  it("surfaces backend refusal reason and nextAction", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        success: false,
        error: "artifact_lineage_mismatch",
        message: "Artifact does not reference original",
        nextAction: "Create a validated revision first",
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const { editApproval } = await import("../../src/ui/api.js");
    const result = await editApproval("apr-1", "art-v2", "reason");

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain("Artifact does not reference original");
    expect(result.nextAction).toBe("Create a validated revision first");
  });
});

// ── FocusPage wiring tests ───────────────────────────────────────────────────

describe("PrincipleDetailPage exposes edit action (PRI-447 / Owner Decision v1)", () => {
  it("renders the backend edit_approval action from availableActions", () => {
    const src = readFileSync(new URL("../../src/ui/pages/principles/PrincipleDetailPage.tsx", import.meta.url), "utf8");
    // SPEC §8.2: edit_approval stays a real action on genuinely supported
    // (pending) subjects — now delivered by the canonical OwnerDecisionView
    // instead of a locally derived button.
    expect(src).toMatch(/edit_approval/);
    expect(src).toMatch(/ownerDecision\.availableActions/);
  });
});
