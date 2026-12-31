// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { FallbackRuntimeSelector } from "../../src/ui/pages/control-center/FallbackRuntimeSelector.js";
import type { RedactedRuntimeProfileSummary } from "../../src/ui/api.js";
import i18n from "../../src/ui/i18n/index.js";

afterEach(cleanup);
const profiles: RedactedRuntimeProfileSummary[] = [
  { id: "primary", type: "pi-ai", label: "Local", readiness: "ready" },
  { id: "backup1", type: "pi-ai", label: "Online 1", readiness: "ready" },
  { id: "backup2", type: "pi-ai", label: "Online 2", readiness: "not_ready" },
  { id: "backup3", type: "pi-ai", label: "Online 3", readiness: "ready" },
  { id: "backup4", type: "pi-ai", label: "Online 4", readiness: "ready" },
  { id: "retired", type: "openclaw", label: "Legacy", readiness: "needs_setup" },
];
const select = (id: string) => fireEvent.change(screen.getByRole("combobox", { name: "Add backup model" }), { target: { value: id } });

describe("Backup runtime selector", () => {
  it("selects existing eligible models, prevents duplicates and caps three, reorders and explicitly saves", async () => {
    await i18n.changeLanguage("en");
    const onSave = vi.fn();
    render(createElement(FallbackRuntimeSelector, { current: [], defaultRuntimeId: "primary", profiles, onSave, saving: false }));
    const add = screen.getByRole("combobox", { name: "Add backup model" });
    expect(screen.queryByRole("option", { name: /Local|Legacy/ })).toBeNull();
    select("backup1");
    expect(screen.queryByRole("option", { name: /Online 1/ })).toBeNull();
    select("backup2");
    select("backup3");
    expect(add.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Move backup2 up" }));
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save backup models" }));
    expect(onSave).toHaveBeenCalledWith(["backup2", "backup1", "backup3"]);
  });
  it("can remove all entries and save empty", async () => {
    await i18n.changeLanguage("en");
    const onSave = vi.fn();
    render(createElement(FallbackRuntimeSelector, { current: ["backup1"], defaultRuntimeId: "primary", profiles, onSave, saving: false }));
    const save = screen.getByRole("button", { name: "Save backup models" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove backup1" }));
    expect(screen.getByText("No backup models configured.")).toBeTruthy();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith([]);
  });
});
