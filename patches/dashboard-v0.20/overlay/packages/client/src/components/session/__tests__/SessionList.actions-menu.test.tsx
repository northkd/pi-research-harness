import { createSlotRegistry, PluginContextProvider, useFolderMenuItem } from "@blackbelt-technology/dashboard-plugin-runtime";
import type { DashboardSession, OpenSpecData } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import { mdiPuzzleOutline } from "@mdi/js";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import * as archiveApi from "../../../lib/api/archived-sessions-api.js";
import { ThemeProvider } from "../../settings/ThemeProvider.js";
import { SessionList } from "../SessionList.js";

vi.mock("@blackbelt-technology/pi-dashboard-speed-plugin", async (importOriginal) => ({
  ...await importOriginal<typeof import("@blackbelt-technology/pi-dashboard-speed-plugin")>(),
  FolderBillingCost: () => <span>¥133.92</span>,
  SessionBillingCost: () => <span>¥64.93</span>,
}));

const cwd = "/work/project";
const live: DashboardSession = {
  id: "s1", cwd, name: "Test session with a long title", source: "tui", status: "idle",
  model: "provider/model", startedAt: Date.now() - 2 * 86_400_000, gitBranch: "main",
  sessionFile: "/sessions/s1.jsonl", tokensIn: 0, tokensOut: 0, cost: 0,
};
const absent: OpenSpecData = {
  initialized: false, changes: [], readiness: { state: "ABSENT" },
};
const ready: OpenSpecData = {
  initialized: true, changes: [], readiness: { state: "READY" },
};
type ListProps = ComponentProps<typeof SessionList>;

beforeEach(() => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderList(props: Partial<ListProps> = {}) {
  const router = memoryLocation({ path: "/", record: true });
  const registry = createSlotRegistry();
  registry.addClaim({
    pluginId: "example", priority: 0, slot: "session-card-action-bar",
    Component: () => <button type="button">Plugin action</button>,
  });
  registry.addClaim({
    pluginId: "example", priority: 0, slot: "sidebar-folder-section",
    Component: () => {
      useFolderMenuItem(cwd, {
        id: "plugin-tool", group: "open", label: "Folder plugin tool", icon: mdiPuzzleOutline, onSelect: () => {},
      });
      return null;
    },
  });
  function List() {
    const [collapsed, setCollapsed] = useState<string[]>([]);
    const [selectedId, setSelectedId] = useState(props.selectedId);
    return (
      <Router hook={router.hook}>
        <ThemeProvider>
          <PluginContextProvider registry={registry}>
            <SessionList
              sessions={[live]}
              onSpawnSession={vi.fn()}
              {...props}
              selectedId={selectedId}
              onSelect={(id) => { setSelectedId(id); props.onSelect?.(id); }}
              collapsedGroups={collapsed}
              onSetFolderCollapsed={(path, value) => {
                setCollapsed((paths) => value ? [...paths, path] : paths.filter((entry) => entry !== path));
              }}
            />
          </PluginContextProvider>
        </ThemeProvider>
      </Router>
    );
  }
  render(<List />);
  return router;
}

const folder = () => screen.getByTestId(`folder-home-row-${cwd}`);
const row = (id = live.id) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
const folderMenu = () => screen.getByTestId(`folder-actions-menu-panel-${cwd}`);
const sessionMenu = (id = live.id) => screen.getByTestId(`session-actions-menu-${id}`);

describe("compact session navigation", () => {
  it("toggles sessions on folder click and keeps billing and setup out of the row", () => {
    renderList({
      sessions: [{ ...live, status: "streaming" }],
      openspecMap: new Map([[cwd, absent]]),
    });
    expect(folder().querySelector("[title='/work/project']")).toBeTruthy();
    expect(screen.queryByText("¥133.92")).toBeNull();
    expect(screen.queryByTestId("folder-openspec-section-absent")).toBeNull();
    expect(row()).toBeTruthy();
    fireEvent.click(within(folder()).getByText("project"));
    expect(row()).toBeNull();
    expect(within(folder()).getByTestId("folder-active-count").textContent).toBe("1");
    fireEvent.click(within(folder()).getByText("project"));
    expect(row()).toBeTruthy();
    expect(within(folder()).queryByTestId("folder-active-count")).toBeNull();
  });

  it("selects a one-line session and edits its title on double-click", () => {
    const onSelect = vi.fn();
    const onRename = vi.fn();
    renderList({ onSelect, onRename });
    const title = within(row()).getByText(live.name!);
    expect(title.getAttribute("title")).toBe(live.name);
    expect(row().textContent).toContain("2d");
    expect(within(row()).queryByText(/model|¥64.93/)).toBeNull();
    expect(within(row()).queryByRole("button", { name: /archive|exit|details/i })).toBeNull();
    expect(row().querySelector(".card-glow-fx")).toBeNull();
    fireEvent.click(row());
    expect(onSelect).toHaveBeenCalledWith(live.id);
    expect(row().getAttribute("aria-current")).toBe("true");
    fireEvent.doubleClick(title);
    const input = within(row()).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRename).toHaveBeenCalledWith(live.id, "Renamed");
  });

  it("opens the folder menu at the pointer and keeps creation, tools, and navigation wired", () => {
    const onOpenResearch = vi.fn();
    const onSpawnSession = vi.fn();
    const onOpenDirectorySettings = vi.fn();
    const onOpenBoard = vi.fn();
    const onUnpinDirectory = vi.fn();
    const onOpenSpecs = vi.fn();
    const onOpenArchive = vi.fn();
    const router = renderList({
      onOpenResearch, onSpawnSession, onOpenDirectorySettings, onOpenBoard, onUnpinDirectory,
      onOpenSpecs, onOpenArchive,
      pinnedDirectories: [cwd], openspecMap: new Map([[cwd, ready]]),
    });
    const open = () => fireEvent.contextMenu(folder(), { clientX: 114, clientY: 122 });
    open();
    expect(folderMenu().style.left).toBe("114px");
    expect(folderMenu().style.top).toBe("122px");
    expect(screen.getByTestId("session-list-scroll").contains(folderMenu())).toBe(false);
    for (const id of [
      "new-session", "new-worktree", "folder-home", "research", "openspec-panel",
      "openspec-specs", "openspec-archive", "project-tools", "directory-settings",
      "project-setup", "manage-worktrees", "billing", "pin", "remove-folder", "refresh-folder",
    ]) {
      expect(within(folderMenu()).getByTestId(`folder-menu-item-${id}`)).toBeTruthy();
    }
    expect(within(folderMenu()).getByText("¥133.92")).toBeTruthy();
    expect(within(folderMenu()).getByRole("menuitem", { name: "Folder plugin tool" })).toBeTruthy();
    fireEvent.click(within(folderMenu()).getByTestId("folder-menu-item-new-session"));
    expect(onSpawnSession).toHaveBeenCalledWith(cwd);
    open();
    fireEvent.click(within(folderMenu()).getByTestId("folder-menu-item-research"));
    expect(onOpenResearch).toHaveBeenCalledWith(cwd);
    open();
    fireEvent.click(within(folderMenu()).getByTestId("folder-menu-item-openspec-panel"));
    expect(onOpenBoard).toHaveBeenCalledWith(cwd);
    open();
    fireEvent.click(within(folderMenu()).getByTestId("folder-menu-item-billing"));
    expect(router.history.at(-1)).toBe("/settings/billing");
  });

  it("opens OpenSpec initialization from the folder menu when offered", () => {
    renderList({ openspecMap: new Map([[cwd, absent]]) });
    fireEvent.contextMenu(folder());
    fireEvent.click(within(folderMenu()).getByTestId("folder-menu-item-openspec-initialize"));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("folder-openspec-initialize")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(row()).toBeTruthy();
  });

  it("keeps Tab inside the repair confirmation and returns to the project tools", () => {
    const broken: OpenSpecData = {
      ...absent,
      readiness: { state: "BROKEN", reason: "missing-changes-dir" },
    };
    renderList({ openspecMap: new Map([[cwd, broken]]) });
    fireEvent.contextMenu(folder());
    fireEvent.click(within(folderMenu()).getByTestId("folder-menu-item-openspec-panel"));
    const repair = screen.getByTestId("folder-openspec-repair");
    repair.focus();
    fireEvent.click(repair);
    const dialogs = screen.getAllByRole("dialog");
    expect(dialogs).toHaveLength(2);
    const confirmation = within(dialogs[1]);
    const cancel = confirmation.getByRole("button", { name: "Cancel" });
    cancel.focus();
    expect(fireEvent.keyDown(cancel, { key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(document.activeElement).toBe(repair);
  });

  it("opens the existing session menu with model, cost and the available actions", () => {
    const onResume = vi.fn();
    renderList({ onResume, onRename: vi.fn(), onShutdown: vi.fn(), onArchiveSession: vi.fn(), onSetSessionTags: vi.fn() });
    fireEvent.contextMenu(row(), { clientX: 89, clientY: 148 });
    const menu = within(sessionMenu());
    expect(sessionMenu().style.left).toBe("89px");
    expect(sessionMenu().style.top).toBe("148px");
    expect(menu.getByText("model").getAttribute("title")).toBe(live.model);
    expect(menu.getByText("¥64.93")).toBeTruthy();
    expect(menu.getByText("Plugin action")).toBeTruthy();
    for (const id of ["fork", "rename", "archive-session", "exit", "tags", "details"]) {
      expect(menu.getByTestId(`session-menu-item-${id}`)).toBeTruthy();
    }
    fireEvent.click(menu.getByTestId("session-menu-item-fork"));
    expect(onResume).toHaveBeenCalledWith(live.id, "fork");
  });

  it("offers stop and force stop for a running session and resume for an ended session", () => {
    const ended = { ...live, id: "ended", status: "ended" as const };
    const onStopSession = vi.fn();
    const onForceKillSession = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderList({
      sessions: [{ ...live, status: "streaming" }, ended],
      onResume: vi.fn(), onStopSession, onForceKillSession,
    });
    fireEvent.contextMenu(row());
    fireEvent.click(within(sessionMenu()).getByTestId("session-menu-item-force-kill"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onForceKillSession).toHaveBeenCalledWith(live.id);
    fireEvent.contextMenu(row());
    fireEvent.click(within(sessionMenu()).getByTestId("session-menu-item-stop"));
    expect(onStopSession).toHaveBeenCalledWith(live.id);
    const endedFold = screen.getByTestId(`folder-ended-toggle-${cwd}`);
    fireEvent.click(endedFold);
    expect(screen.getAllByTestId(`folder-ended-toggle-${cwd}`)).toHaveLength(1);
    expect(endedFold.compareDocumentPosition(row(ended.id)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.contextMenu(row(ended.id));
    expect(within(sessionMenu(ended.id)).getByTestId("session-menu-item-resume")).toBeTruthy();
  });

  it("edits the tags on the clicked session without selecting it", () => {
    const onSetSessionTags = vi.fn();
    const onSelect = vi.fn();
    renderList({ onSetSessionTags, onSelect });
    fireEvent.contextMenu(row());
    fireEvent.click(within(sessionMenu()).getByTestId("session-menu-item-tags"));
    const dialog = within(screen.getByTestId("session-tags-dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Add tag" }));
    const input = dialog.getByRole("textbox");
    fireEvent.change(input, { target: { value: "important" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSetSessionTags).toHaveBeenCalledWith(live.id, ["important"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps restore and delete in the archived row's menu", async () => {
    const item = {
      id: "archived", cwd, groupPath: cwd, name: "Archived transcript",
      endedAt: live.startedAt, archivedAt: Date.now(), sessionFile: "/sessions/archived.jsonl",
    };
    vi.spyOn(archiveApi, "fetchArchivedSessions").mockResolvedValue({ items: [item] });
    const onUnarchiveSession = vi.fn();
    renderList({ archivedCountMap: new Map([[cwd, 1]]), onUnarchiveSession });
    fireEvent.click(screen.getByTestId(`folder-archive-toggle-${cwd}`));
    const archived = await screen.findByTestId("archived-session-row");
    expect(within(archived).queryByTestId("session-unarchive-btn")).toBeNull();
    fireEvent.contextMenu(archived);
    const menu = within(sessionMenu(item.id));
    expect(menu.getByTestId("archived-delete-btn")).toBeTruthy();
    fireEvent.click(menu.getByTestId("session-unarchive-btn"));
    expect(onUnarchiveSession).toHaveBeenCalledWith(item.id);
    await screen.findByTestId("archived-session-row");
  });

  it("shares one menu across rows and restores keyboard focus on Escape", () => {
    renderList();
    const toggle = within(folder()).getByTestId("folder-toggle-btn");
    toggle.focus();
    fireEvent.keyDown(toggle, { key: "F10", shiftKey: true });
    expect(screen.getAllByRole("menu")).toEqual([folderMenu()]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole("menu")).toBeNull();

    row().focus();
    fireEvent.keyDown(row(), { key: "ContextMenu" });
    expect(screen.getAllByRole("menu")).toEqual([sessionMenu()]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(row());
    fireEvent.contextMenu(row());
    fireEvent.contextMenu(folder());
    expect(screen.getAllByRole("menu")).toEqual([folderMenu()]);
    fireEvent.contextMenu(row());
    expect(screen.getAllByRole("menu")).toEqual([sessionMenu()]);
  });

  it("clamps the portal to the viewport near the bottom-right corner", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(240);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
    renderList();
    const atEdge = { clientX: window.innerWidth - 2, clientY: window.innerHeight - 2 };
    for (const [target, menu] of [[folder(), folderMenu], [row(), sessionMenu]] as const) {
      fireEvent.contextMenu(target, atEdge);
      expect(menu().style.left).toBe(`${window.innerWidth - 248}px`);
      expect(menu().style.top).toBe(`${window.innerHeight - 308}px`);
    }
  });
});
