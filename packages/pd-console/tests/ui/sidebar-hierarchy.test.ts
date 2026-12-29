// @vitest-environment jsdom
/**
 * UX-11: Sidebar editorial hierarchy & disclosure interaction tests.
 *
 * The unified workbench (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1)
 * keeps the five daily pages in the open: today, pain signals, the principle
 * library, activation, and ingestion health. Governance & Diagnostics (5)
 * starts collapsed.
 * - Clicking a group toggle expands/collapses it and toggles keyboard tabIndex.
 * - Landing directly on a nested route (/control-center, /examiner)
 *   auto-expands the containing group; manually collapsing while on that route
 *   surfaces the quiet active-route orientation dot.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AppSidebar, visibleExploreNavItems, visibleMainNavItems } from "../../src/ui/components/layout/app-sidebar.js";

const { tStub, i18nStub, setThemeMock } = vi.hoisted(() => ({
  tStub: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  i18nStub: { language: "zh-CN", changeLanguage: vi.fn() },
  setThemeMock: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tStub, i18n: i18nStub }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("../../src/ui/components/theme-provider.js", () => ({
  useTheme: () => ({ theme: "light", setTheme: setThemeMock }),
}));

vi.mock("../../src/ui/components/layout/workspace-identity-badge.js", () => ({
  WorkspaceIdentityBadge: () => null,
}));

afterEach(cleanup);

function renderSidebar(initialPath: string) {
  return render(
    createElement(
      MemoryRouter,
      { initialEntries: [initialPath] },
      createElement(AppSidebar, {}),
    ),
  );
}

describe("AppSidebar UX-11 editorial hierarchy", () => {
  it("keeps the five daily pages in the open, in the Owner's order, and collapses governance & diagnostics by default on /focus", () => {
    renderSidebar("/focus");

    expect(visibleMainNavItems().map((item) => item.id)).toEqual(["focus", "pain", "principles", "activation", "ingestion-status"]);
    expect(screen.getByTestId("nav-focus").getAttribute("aria-current")).toBe("page");
    for (const id of ["pain", "principles", "activation", "ingestion-status"]) {
      // A daily page is always reachable: not inside a collapsed drawer.
      expect(screen.getByTestId(`nav-${id}`).getAttribute("tabindex")).toBeNull();
    }

    const exploreToggle = screen.getByTestId("nav-group-explore-toggle");
    expect(exploreToggle.getAttribute("aria-expanded")).toBe("false");
    expect(visibleExploreNavItems().map((item) => item.id)).toEqual(["debt", "intent", "control-center", "examiner", "failed-tasks"]);

    // Collapsed child links are removed from keyboard tab order
    expect(screen.getByTestId("nav-debt").getAttribute("tabindex")).toBe("-1");
    expect(screen.getByTestId("nav-examiner").getAttribute("tabindex")).toBe("-1");

    // Bottom utility links remain directly visible
    expect(screen.getByTestId("nav-settings")).toBeTruthy();
    expect(screen.getByTestId("nav-update")).toBeTruthy();
    expect(screen.getByTestId("nav-report-problem")).toBeTruthy();
  });

  it("toggles the Governance & Diagnostics group open and closed on click", () => {
    renderSidebar("/focus");

    const toggle = screen.getByTestId("nav-group-explore-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("nav-debt").getAttribute("tabindex")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("nav-debt").getAttribute("tabindex")).toBe("-1");
  });

  it("auto-expands the containing group on nested routes and shows a quiet orientation dot if manually collapsed", () => {
    renderSidebar("/control-center");

    const exploreToggle = screen.getByTestId("nav-group-explore-toggle");
    expect(exploreToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("nav-control-center").getAttribute("aria-current")).toBe("page");
    expect(screen.queryByTestId("nav-group-explore-active-indicator")).toBeNull();

    // Manually collapsing while on /control-center reveals the quiet gov-blue dot
    fireEvent.click(exploreToggle);
    expect(exploreToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("nav-group-explore-active-indicator")).toBeTruthy();
  });

  it("auto-expands the same group when visiting /examiner", () => {
    renderSidebar("/examiner");

    const exploreToggle = screen.getByTestId("nav-group-explore-toggle");
    expect(exploreToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("nav-examiner").getAttribute("aria-current")).toBe("page");
  });
});
