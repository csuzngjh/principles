/**
 * IntentPage — source-code & i18n contract test
 *
 * Covers the five-state hero / section-state chips / usage card / wizard
 * and verifies that retired `intent_engineering` toggle UI (`FlagControlCard`,
 * `FlagStatusBadge`, `patchFeatureFlag("intent_engineering", ...)`) is gone.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(__dirname, "..", "..", "src", "ui");

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf-8");
}

describe("IntentPage: retired intent_engineering toggle UI removed (Batch 2)", () => {
  const source = readSrc("pages/intent/IntentPage.tsx");

  it("removes FlagControlCard, FlagStatusBadge, FlagDisabledBanner, and patchFeatureFlag", () => {
    expect(source).not.toContain("FlagControlCard");
    expect(source).not.toContain("FlagStatusBadge");
    expect(source).not.toMatch(/function\s+FlagDisabledBanner\s*\(/);
    expect(source).not.toContain("patchFeatureFlag");
    expect(source).not.toContain("intent_engineering");
  });

  it("surfaces load errors with toast.error", () => {
    expect(source).toContain("toast.error");
  });
});

describe("IntentPage: five-state hero + section states (PRI-1235, SPEC §11.3/§11.4/§11.7)", () => {
  const source = readSrc("pages/intent/IntentPage.tsx");

  it("derives the UI state with the strict priority Error → Missing → readiness", () => {
    expect(source).toContain("deriveIntentUiState");
    // Missing is keyed off reason not_found — NEVER off contentReadiness.
    expect(source).toMatch(/summary\.reason === 'not_found'\) return 'missing'/);
  });

  it("renders the state hero with a data-intent-state attribute for e2e assertions", () => {
    expect(source).toContain("data-intent-state={state}");
  });

  it("shows the usable section count (N / 5) from the SERVER projection", () => {
    expect(source).toContain("status.sectionCount");
    expect(source).toContain("usableSectionCount");
  });

  it("renders per-section state chips from the server sectionStates (no client template matching)", () => {
    expect(source).toContain("SectionStateChip");
    expect(source).toContain("summary.sectionStates?.[key]");
    expect(source).not.toMatch(/classifyIntentSectionContent/);
  });

  it("renders the usage explanation card with the not-a-RuleCode disclaimer (§11.7)", () => {
    expect(source).toContain("UsageCard");
    expect(source).toContain("usage.note");
  });

  it("wizard finish summary classifies with the SAME Core function as the server (PR #2684 review)", () => {
    const wizard = readSrc("pages/intent/IntentOnboarding.tsx");
    expect(wizard).toContain("classifyIntentSectionContent");
    expect(wizard).toContain('from "@principles/core/runtime/intent-browser"');
    expect(wizard).toContain("classifyIntentSectionContent(key, value, lang).state");
    expect(wizard).toContain("sectionStates.${state}");
    expect(wizard).toContain("state === 'placeholder'");
    expect(wizard).not.toMatch(/const filled = value\.trim\(\)\.length > 0/);
    expect(wizard).toMatch(/OnboardingModal\(\{ onComplete, onSkip, onClose, lang \}/);
    expect(wizard).toMatch(/lang=\{lang\}/);
  });

  it("keeps Decision Summary, Version History, editor, warnings, meta, edit entry", () => {
    expect(source).toContain("DecisionSummarySection");
    expect(source).toContain("VersionEntry");
    expect(source).toContain("IntentEditor");
    expect(source).toContain("WarningItem");
    expect(source).toContain("MetaRow");
    expect(source).toContain("EditEntry");
  });
});

describe("IntentPage i18n: status / usage keys exist in BOTH languages (PRI-1235)", () => {
  const zh = JSON.parse(readSrc("i18n/zh-CN.json"));
  const en = JSON.parse(readSrc("i18n/en.json"));

  const requiredPaths = [
    ["pages", "intent", "status", "missing"],
    ["pages", "intent", "status", "templateOnly"],
    ["pages", "intent", "status", "incomplete"],
    ["pages", "intent", "status", "configured"],
    ["pages", "intent", "status", "error"],
    ["pages", "intent", "status", "sectionCount"],
    ["pages", "intent", "sectionStates", "authored"],
    ["pages", "intent", "sectionStates", "placeholder"],
    ["pages", "intent", "sectionStates", "missing"],
    ["pages", "intent", "usage", "title"],
    ["pages", "intent", "usage", "line1"],
    ["pages", "intent", "usage", "line5"],
    ["pages", "intent", "usage", "note"],
  ] as const;

  it("zh-CN has every required key", () => {
    for (const pathSegments of requiredPaths) {
      let node: unknown = zh;
      for (const segment of pathSegments) {
        expect(node, pathSegments.join(".")).not.toBeNull();
        expect(typeof node).toBe("object");
        node = (node as Record<string, unknown>)[segment];
      }
      expect(typeof node, pathSegments.join(".")).toBe("string");
      expect((node as string).length, pathSegments.join(".")).toBeGreaterThan(0);
    }
  });

  it("en has every required key", () => {
    for (const pathSegments of requiredPaths) {
      let node: unknown = en;
      for (const segment of pathSegments) {
        expect(node, pathSegments.join(".")).not.toBeNull();
        expect(typeof node).toBe("object");
        node = (node as Record<string, unknown>)[segment];
      }
      expect(typeof node, pathSegments.join(".")).toBe("string");
      expect((node as string).length, pathSegments.join(".")).toBeGreaterThan(0);
    }
  });

  it("sectionCount interpolation uses {{count}} in both languages", () => {
    expect(zh.pages.intent.status.sectionCount).toContain("{{count}}");
    expect(en.pages.intent.status.sectionCount).toContain("{{count}}");
  });
});
