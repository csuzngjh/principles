// @vitest-environment jsdom
/**
 * UX-11: Sidebar editorial hierarchy & disclosure interaction tests.
 *
 * Verifies:
 * - Default daily route (/focus) keeps primary 3 items visible while
 *   Governance & Diagnostics (5) and Technical (2) start collapsed.
 * - Clicking a group toggle expands/collapses it and toggles keyboard tabIndex.
 * - Landing directly on a nested route (/pain, /control-center, /examiner)
 *   auto-expands the containing group; manually collapsing while on that route
 *   surfaces the quiet active-route orientation dot.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AppSidebar } from "../../src/ui/components/layout/app-sidebar.js";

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
  it("shows the 3 daily primary items and collapses explore & technical groups by default on /focus", () => {
    renderSidebar("/focus");

    expect(screen.getByTestId("nav-focus").getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("nav-principles")).toBeTruthy();
    expect(screen.getByTestId("nav-activation")).toBeTruthy();

    const exploreToggle = screen.getByTestId("nav-group-explore-toggle");
    const techToggle = screen.getByTestId("nav-group-technical-toggle");
    expect(exploreToggle.getAttribute("aria-expanded")).toBe("false");
    expect(techToggle.getAttribute("aria-expanded")).toBe("false");

    // Collapsed child links are removed from keyboard tab order
    expect(screen.getByTestId("nav-pain").getAttribute("tabindex")).toBe("-1");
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
    expect(screen.getByTestId("nav-pain").getAttribute("tabindex")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("nav-pain").getAttribute("tabindex")).toBe("-1");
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

  it("auto-expands the Technical group when visiting /examiner", () => {
    renderSidebar("/examiner");

    const techToggle = screen.getByTestId("nav-group-technical-toggle");
    expect(techToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("nav-examiner").getAttribute("aria-current")).toBe("page");
  });
});
