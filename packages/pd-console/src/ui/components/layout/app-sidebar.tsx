import * as React from "react";
import { Link, useLocation } from "react-router-dom";
import {
  Sun,
  Moon,
  Focus,
  AlertTriangle,
  AlertCircle,
  BookOpen,
  Zap,
  Archive,
  Compass,
  FlaskConical,
  Settings,
  SlidersHorizontal,
  MessageSquare,
  RefreshCw,
  Languages,
  Menu,
  Activity,
  ChevronRight,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "../theme-provider.js";
import { useTranslation } from "react-i18next";
import { cn } from "../../../lib/utils.js";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "../ui/sheet.js";
import { WorkspaceIdentityBadge } from "./workspace-identity-badge.js";
import { useUpdateTrackerOptional } from "../../contexts/UpdateContext.js";

export interface SidebarNavItem {
  id: string;
  labelKey: string;
  href: string;
  icon: LucideIcon;
}

function ThresholdMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 28 28"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <path d="M6 4V24M22 4V24M2 14H26" strokeLinecap="square" />
      <circle cx="14" cy="14" r="2.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Primary daily loop — the three pages an Owner actually visits day-to-day:
 * review pending decisions, browse active principles, and verify activation.
 */
const primaryNavItems: SidebarNavItem[] = [
  { id: "focus", labelKey: "components.sidebar.focus", href: "/focus", icon: Focus },
  { id: "principles", labelKey: "components.sidebar.principles", href: "/principles", icon: BookOpen },
  { id: "activation", labelKey: "components.sidebar.activation", href: "/activation", icon: Zap },
];

/**
 * Deeper governance and diagnostic surfaces — kept one click away in a
 * structured, auto-expanding drawer so the daily path stays calm and scannable.
 */
const exploreNavItems: SidebarNavItem[] = [
  { id: "pain", labelKey: "components.sidebar.pain", href: "/pain", icon: AlertTriangle },
  { id: "debt", labelKey: "components.sidebar.debt", href: "/debt", icon: Archive },
  { id: "intent", labelKey: "components.sidebar.intent", href: "/intent", icon: Compass },
  { id: "control-center", labelKey: "components.sidebar.controlCenter", href: "/control-center", icon: SlidersHorizontal },
  { id: "ingestion-status", labelKey: "components.sidebar.ingestionStatus", href: "/ingestion-status", icon: Activity },
];

/**
 * System utility links — anchored in the bottom dock so Settings, Updates
 * (including live update progress), and Problem Reporting stay effortless to reach.
 */
const utilityNavItems: SidebarNavItem[] = [
  { id: "settings", labelKey: "components.sidebar.settings", href: "/settings", icon: Settings },
  { id: "update", labelKey: "components.sidebar.update", href: "/update", icon: RefreshCw },
  { id: "report-problem", labelKey: "components.sidebar.reportProblem", href: "/report-problem", icon: MessageSquare },
];

/**
 * Engineering-facing surfaces stay reachable in a collapsed group so the
 * Owner's daily path stays quiet, while Updates stays directly visible next to
 * Settings so Owners can check and track releases without hunting inside Technical.
 */
const technicalNavItems: SidebarNavItem[] = [
  { id: "examiner", labelKey: "components.sidebar.examiner", href: "/examiner", icon: FlaskConical },
  { id: "failed-tasks", labelKey: "components.sidebar.failedTasks", href: "/failed-tasks", icon: AlertCircle },
];

/**
 * Daily-path primary navigation entries.
 */
export function visibleMainNavItems(): SidebarNavItem[] {
  return primaryNavItems;
}

/**
 * Governance & diagnostic entries housed in the expandable secondary drawer.
 */
export function visibleExploreNavItems(): SidebarNavItem[] {
  return exploreNavItems;
}

/**
 * System utility entries anchored in the bottom dock.
 */
export function visibleUtilityNavItems(): SidebarNavItem[] {
  return utilityNavItems;
}

/** Engineering-facing entries stay reachable, in their own group. */
export function visibleTechnicalNavItems(): SidebarNavItem[] {
  return technicalNavItems;
}

function SidebarDisclosureGroup({
  testId,
  label,
  items,
  isActive,
  onNavigate,
  touchTargets,
}: {
  testId: string;
  label: string;
  items: SidebarNavItem[];
  isActive: (href: string) => boolean;
  onNavigate?: () => void;
  touchTargets?: boolean;
}) {
  const { t } = useTranslation();
  const hasActiveChild = items.some((item) => isActive(item.href));
  const [isOpen, setIsOpen] = React.useState(hasActiveChild);
  const panelId = React.useId();

  // Auto-open whenever the user lands on a nested route (e.g. via deep link
  // or in-page shortcut) so sidebar orientation is never lost.
  React.useEffect(() => {
    if (hasActiveChild) {
      setIsOpen(true);
    }
  }, [hasActiveChild]);

  if (items.length === 0) return null;

  return (
    <div className="px-3" data-testid={testId}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={panelId}
        data-testid={`${testId}-toggle`}
        onClick={() => setIsOpen((prev) => !prev)}
        className={cn(
          "group flex w-full items-center justify-between gap-2 rounded-[var(--radius-md)] px-2 text-left transition-colors duration-150 hover:bg-paper-2/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40",
          touchTargets ? "min-h-[44px] py-2" : "py-1.5"
        )}
      >
        <span className="flex items-center gap-2 min-w-0">
          <ChevronRight
            className={cn(
              "h-3.5 w-3.5 flex-shrink-0 transition-transform duration-200 motion-reduce:transition-none",
              isOpen ? "rotate-90 text-ink-2" : "text-ink-4 group-hover:text-ink-2"
            )}
            aria-hidden="true"
          />
          <span
            className={cn(
              "truncate text-[12px] font-medium transition-colors",
              hasActiveChild || isOpen ? "text-ink" : "text-ink-3 group-hover:text-ink"
            )}
          >
            {label}
          </span>
        </span>
        <span className="flex items-center gap-1.5 flex-shrink-0">
          {!isOpen && hasActiveChild && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-gov"
              data-testid={`${testId}-active-indicator`}
              aria-hidden="true"
            />
          )}
          <span className="rounded-[var(--radius-sm)] border border-line/70 bg-paper-2/80 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-ink-4">
            {items.length}
          </span>
        </span>
      </button>

      <div
        id={panelId}
        aria-hidden={!isOpen}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0 pointer-events-none"
        )}
      >
        <div className="overflow-hidden">
          <div className="ml-[13px] mt-1 pl-2.5 border-l border-line/80 space-y-0.5 pb-1">
            {items.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.href);
              return (
                <Link
                  key={item.id}
                  to={item.href}
                  data-testid={`nav-${item.id}`}
                  aria-current={active ? "page" : undefined}
                  tabIndex={isOpen ? undefined : -1}
                  onClick={onNavigate}
                  className={cn(
                    "group flex items-center gap-2.5 px-2.5 rounded-[var(--radius-sm)] text-[12px] transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40",
                    touchTargets ? "min-h-[44px] py-2" : "py-1.5",
                    active
                      ? "bg-panel text-ink font-medium ring-1 ring-line/75 shadow-[0_1px_2px_rgba(31,41,51,0.05)] dark:shadow-none"
                      : "text-ink-3 hover:text-ink hover:bg-paper-2/80"
                  )}
                >
                  <Icon
                    className={cn(
                      "h-3.5 w-3.5 flex-shrink-0 transition-colors",
                      active ? "text-gov" : "text-ink-4 group-hover:text-ink-2"
                    )}
                    aria-hidden="true"
                  />
                  <span className="flex-1 truncate">{t(item.labelKey)}</span>
                </Link>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Shared sidebar body — rendered by the desktop aside and by the narrow-screen
 * drawer (SPEC-PD-UIUX-001 R3). Display-only: navigation targets and flags are
 * unchanged; `onNavigate` lets the drawer close after a selection.
 */
function SidebarContent({
  featureFlags: _featureFlags,
  onNavigate,
  touchTargets,
}: {
  featureFlags?: Record<string, { enabled: boolean }>;
  onNavigate?: () => void;
  touchTargets?: boolean;
}) {
  const location = useLocation();
  const { theme, setTheme } = useTheme();
  const { t, i18n } = useTranslation();
  const updateTracker = useUpdateTrackerOptional();
  const isUpdateRunning = updateTracker !== null && (
    updateTracker.inProgress !== null
    || (updateTracker.handoverWait !== null && updateTracker.handoverWait.owner !== "manual")
  );

  const isActive = (href: string) => {
    if (href === "/") return location.pathname === "/";
    return location.pathname === href || location.pathname.startsWith(href + "/");
  };

  const toggleLanguage = () => {
    const nextLang = i18n.language === "zh-CN" ? "en" : "zh-CN";
    i18n.changeLanguage(nextLang);
    localStorage.setItem("pd-language", nextLang);
  };

  const themeToggleLabel = theme === "dark"
    ? t("components.sidebar.themeToLight")
    : t("components.sidebar.themeToDark");
  const themeToggleShort = theme === "dark"
    ? t("components.sidebar.themeLightShort", { defaultValue: "亮色" })
    : t("components.sidebar.themeDarkShort", { defaultValue: "暗色" });

  return (
    <>
      {/* Workspace identity — always visible answer to "which room am I in"
          (incident 2026-12-15: two months of invisible data behind a console
          bound to the wrong workspace, because nothing named it). */}
      <WorkspaceIdentityBadge />
      <div className="mx-4 border-b border-line/70" aria-hidden="true" />

      {/* Main nav */}
      <nav
        className="flex-1 py-3 overflow-y-auto space-y-4"
        aria-label={t("components.sidebar.navigation", { defaultValue: "主导航" })}
      >
        {/* Daily core loop */}
        <div className="px-3" data-testid="nav-group-primary">
          <div className="px-2.5 pb-1.5 text-eyebrow font-mono tracking-[var(--tracking-wide)] uppercase text-ink-4">
            {t("components.sidebar.dailySection", { defaultValue: "日常" })}
          </div>
          <div className="space-y-1">
            {visibleMainNavItems().map((item) => {
              const Icon = item.icon;
              const active = isActive(item.href);
              return (
                <Link
                  key={item.id}
                  to={item.href}
                  data-testid={`nav-${item.id}`}
                  aria-current={active ? "page" : undefined}
                  onClick={onNavigate}
                  className={cn(
                    "group relative flex items-center gap-3 px-3 rounded-[var(--radius-md)] text-body transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40",
                    touchTargets ? "min-h-[44px] py-2.5" : "py-2",
                    active
                      ? "bg-panel text-ink font-medium ring-1 ring-line/80 shadow-[0_1px_2px_rgba(31,41,51,0.06)] dark:shadow-none"
                      : "text-ink-2 hover:text-ink hover:bg-paper-2/80"
                  )}
                >
                  {active && (
                    <span
                      className="absolute left-0 top-1/2 -translate-y-1/2 h-4 w-[2.5px] rounded-r-full bg-gov"
                      aria-hidden="true"
                    />
                  )}
                  <Icon
                    className={cn(
                      "h-4 w-4 flex-shrink-0 transition-colors",
                      active ? "text-gov" : "text-ink-4 group-hover:text-ink-2"
                    )}
                    aria-hidden="true"
                  />
                  <span className="flex-1 truncate">{t(item.labelKey)}</span>
                </Link>
              );
            })}
          </div>
        </div>

        {/* Expandable deeper governance & diagnostics + technical */}
        <div className="pt-3 border-t border-line/70 space-y-1">
          <SidebarDisclosureGroup
            testId="nav-group-explore"
            label={t("components.sidebar.exploreGroup", { defaultValue: "治理与诊断" })}
            items={visibleExploreNavItems()}
            isActive={isActive}
            onNavigate={onNavigate}
            touchTargets={touchTargets}
          />
          <SidebarDisclosureGroup
            testId="nav-group-technical"
            label={t("components.sidebar.technical", { defaultValue: "技术" })}
            items={visibleTechnicalNavItems()}
            isActive={isActive}
            onNavigate={onNavigate}
            touchTargets={touchTargets}
          />
        </div>
      </nav>

      {/* Bottom utility dock */}
      <div className="px-3 pt-2.5 pb-3 border-t border-line/80 bg-surface">
        <div className="space-y-0.5" data-testid="nav-group-utility">
          {visibleUtilityNavItems().map((item) => {
            const Icon = item.icon;
            const active = isActive(item.href);
            const showUpdateActive = item.id === "update" && isUpdateRunning;
            return (
              <Link
                key={item.id}
                to={item.href}
                data-testid={`nav-${item.id}`}
                aria-current={active ? "page" : undefined}
                onClick={onNavigate}
                className={cn(
                  "group flex items-center gap-2.5 px-2.5 rounded-[var(--radius-sm)] text-[12px] transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40",
                  touchTargets ? "min-h-[44px] py-2" : "py-1.5",
                  active
                    ? "bg-panel text-ink font-medium ring-1 ring-line/75"
                    : "text-ink-4 hover:text-ink hover:bg-paper-2/80"
                )}
              >
                <Icon
                  className={cn(
                    "h-3.5 w-3.5 flex-shrink-0 transition-colors",
                    showUpdateActive
                      ? "animate-spin text-gov"
                      : active
                        ? "text-gov"
                        : "text-ink-4 group-hover:text-ink-2"
                  )}
                  aria-hidden="true"
                />
                <span className="flex-1 truncate">{t(item.labelKey)}</span>
                {showUpdateActive && (
                  <span
                    className="text-[10px] font-mono text-gov bg-gov/10 border border-gov/25 rounded-[2px] px-1.5 py-0.5"
                    data-testid="nav-update-badge"
                  >
                    {t("pages.update.updatingBadge", { defaultValue: "更新中" })}
                  </span>
                )}
              </Link>
            );
          })}
        </div>

        {/* Compact segmented preferences strip */}
        <div className="grid grid-cols-2 gap-1.5 mt-2.5 pt-2.5 border-t border-line/60">
          <button
            type="button"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            aria-label={themeToggleLabel}
            title={themeToggleLabel}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-line/70 bg-paper-2/50 px-2 text-[11px] font-medium text-ink-3 hover:text-ink hover:bg-paper-2 hover:border-line-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40",
              touchTargets ? "min-h-[44px]" : "h-8"
            )}
          >
            {theme === "dark" ? (
              <Sun className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            ) : (
              <Moon className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">{themeToggleShort}</span>
          </button>

          <button
            type="button"
            onClick={toggleLanguage}
            aria-label={t("components.sidebar.switchLanguage")}
            title={t("components.sidebar.switchLanguage")}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-line/70 bg-paper-2/50 px-2 text-[11px] font-medium text-ink-3 hover:text-ink hover:bg-paper-2 hover:border-line-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gov/40",
              touchTargets ? "min-h-[44px]" : "h-8"
            )}
          >
            <Languages className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            <span className="truncate">{i18n.language === "zh-CN" ? "English" : "中文"}</span>
          </button>
        </div>
      </div>
    </>
  );
}

export function AppSidebar({ featureFlags }: { featureFlags?: Record<string, { enabled: boolean }> }) {
  return (
    <aside className="w-[256px] h-screen fixed left-0 top-0 hidden lg:flex flex-col bg-surface border-r border-line flex-shrink-0 z-20">
      {/* Brand area */}
      <div className="px-5 pt-5 pb-3.5">
        <div className="flex items-center gap-2.5">
          <ThresholdMark className="w-6 h-6 text-gov" />
          <div>
            <div className="font-mono text-[14px] tracking-[0.16em] font-bold text-ink">
              PD
            </div>
            <div className="font-mono text-caption tracking-[0.14em] text-ink-3">
              GOVERNANCE WORKSPACE
            </div>
          </div>
        </div>
      </div>
      <SidebarContent featureFlags={featureFlags} />
    </aside>
  );
}

/**
 * Narrow-screen shell replacement for the fixed 256px sidebar (R3): a top bar
 * with a 44px menu button opening a left Sheet drawer. Radix Dialog provides
 * focus trapping, Esc-to-close and focus return to the trigger; selecting a
 * route closes the drawer. Desktop keeps the fixed sidebar (lg and up).
 */
export function MobileNav({ featureFlags }: { featureFlags?: Record<string, { enabled: boolean }> }) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const location = useLocation();

  // Route changes (e.g. browser back/forward) close the drawer so the main
  // content is never left behind a stale overlay.
  React.useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  // SPEC-PD-UIUX-001 R3 (Owner review Q2): the Sheet portals to <body>, so
  // growing a 390px window to desktop left the overlay + focus trap alive over
  // the now-visible fixed sidebar. Crossing INTO the desktop breakpoint closes
  // the drawer; where focus lands is decided in onCloseAutoFocus below (the
  // hidden trigger cannot receive it on desktop).
  React.useEffect(() => {
    const desktop = window.matchMedia("(min-width: 1024px)");
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches && open) {
        setOpen(false);
      }
    };
    desktop.addEventListener("change", onChange);
    return () => desktop.removeEventListener("change", onChange);
  }, [open]);

  return (
    <header className="lg:hidden fixed top-0 left-0 right-0 z-30 h-14 flex items-center gap-2 px-3 bg-surface border-b border-line">
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <button
            type="button"
            data-testid="mobile-nav-trigger"
            aria-label={t("components.sidebar.openMenu")}
            className="inline-flex items-center justify-center h-11 w-11 rounded-[var(--radius-sm)] text-ink-3 hover:text-ink hover:bg-paper-2 transition-colors"
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
          </button>
        </SheetTrigger>
        <SheetContent
          side="left"
          className="w-[280px] max-w-[85vw] p-0 border-r border-line bg-surface flex flex-col"
          data-testid="mobile-nav-drawer"
          onCloseAutoFocus={(event) => {
            // On desktop the trigger is display:none and cannot take focus
            // back (review Q2): hand focus to the main content instead. On
            // mobile keep Radix's default return-to-trigger behavior.
            if (window.matchMedia("(min-width: 1024px)").matches) {
              event.preventDefault();
              const main = document.getElementById("main-content");
              if (main instanceof HTMLElement) {
                main.focus({ preventScroll: true });
              }
            }
          }}
        >
          <SheetTitle className="sr-only">{t("components.sidebar.navigation")}</SheetTitle>
          <SheetDescription className="sr-only">{t("components.sidebar.navigationDescription")}</SheetDescription>
          <div className="px-5 pt-5 pb-3.5">
            <div className="flex items-center gap-2.5">
              <ThresholdMark className="w-6 h-6 text-gov" />
              <div>
                <div className="font-mono text-[14px] tracking-[0.16em] font-bold text-ink">PD</div>
                <div className="font-mono text-caption tracking-[0.14em] text-ink-3">GOVERNANCE WORKSPACE</div>
              </div>
            </div>
          </div>
          <SidebarContent featureFlags={featureFlags} onNavigate={() => setOpen(false)} touchTargets />
        </SheetContent>
      </Sheet>
      <div className="flex items-center gap-2 min-w-0">
        <ThresholdMark className="w-5 h-5 text-gov flex-shrink-0" />
        <span className="font-mono text-[12px] tracking-[0.12em] font-bold text-ink truncate">PD</span>
      </div>
    </header>
  );
}
