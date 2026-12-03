import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/event-reducer.js";
import { SessionPlanStrip } from "../chat/SessionPlanStrip.js";
import type { CollaborationSnapshot } from "../research/use-research-collaboration.js";

const connection = vi.hoisted(() => ({ socket: null as EventTarget | null }));
vi.mock("@blackbelt-technology/dashboard-plugin-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("@blackbelt-technology/dashboard-plugin-runtime")>(),
  usePluginSocket: () => connection.socket,
  useShellConnectionStatus: () => "connected",
}));

afterEach(() => {
  cleanup();
  connection.socket = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function collaboration(cwd: string, status: string, task = "Na掺杂空位｜核对端点数据"): CollaborationSnapshot {
  return {
    schema: "pi-research-collaboration.v1", cwd, adopted: true, revision: 1,
    currentMainSessionId: "main", currentTenureId: "tenure", nativeQueue: [],
    limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 8 },
    tenures: [{ id: "tenure", ordinal: 1, mainSessionId: "main", status: "current", startedAt: "2026-10-30T00:00:00Z",
      sessionIds: ["main", "worker"], snapshots: {} }],
    plans: [
      { id: "main-plan", parentSessionId: "main", tenureId: "tenure", createdAt: "2026-10-31T00:00:00Z",
        tasks: [{ id: "task", role: "review", task, status, sessionId: "worker" }] },
      { id: "nested-plan", parentSessionId: "worker", tenureId: "tenure", createdAt: "2026-11-01T00:00:00Z",
        tasks: [{ id: "nested-task", role: "review", task: "Nested worker plan", status: "running" }] },
    ],
  };
}

const json = (snapshot: CollaborationSnapshot) => new Response(JSON.stringify(snapshot));
const project = { cwd: "/research-project" };
const props = { session: project, messages: [], connectionGeneration: 1, canLoadResearch: true };

function send(message: object) {
  connection.socket?.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
}

describe("composer plan selection", () => {
  it("uses the session checklist when present", () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const messages: ChatMessage[] = [{ id: "latest", role: "toolResult", content: "todo_write", toolName: "todo_write", timestamp: 1,
      args: { title: "我的待办", todos: [{ content: "Review", status: "pending" }] } }];
    render(<SessionPlanStrip {...props} messages={messages} />);
    expect(screen.getByRole("button", { name: /我的待办 Review/ })).toBeTruthy();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("loads an adopted directory's main wave, refreshes on WS hints and reconnects without polling", async () => {
    let current = collaboration(project.cwd, "completed");
    const fetcher = vi.fn(async () => json(current));
    vi.stubGlobal("fetch", fetcher);
    connection.socket = new EventTarget();
    const view = render(<SessionPlanStrip {...props} />);
    const strip = within(await screen.findByTestId("session-research-plan"));
    expect(strip.getByRole("button", { name: /全部步骤已完成/ }).getAttribute("aria-expanded")).toBe("false");
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();

    current = collaboration(project.cwd, "blocked");
    await act(async () => {
      send({ type: "session_updated", sessionId: "unrelated", updates: { status: "idle" } });
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      send({ type: "session_updated", sessionId: "worker", updates: { status: "idle" } });
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(strip.getByRole("listitem").dataset.status).toBe("blocked");
    expect(strip.getByText("受阻")).toBeTruthy();

    current = collaboration(project.cwd, "running");
    await act(async () => {
      send({ type: "event", sessionId: "main", event: { eventType: "tool_execution_end", data: { toolName: "research_dispatch" } } });
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(strip.getByRole("listitem").dataset.status).toBe("in_progress");
    current = collaboration(project.cwd, "completed");
    await act(async () => { view.rerender(<SessionPlanStrip {...props} connectionGeneration={2} />); });
    expect(screen.getByRole("button", { name: /全部步骤已完成/ }).getAttribute("aria-expanded")).toBe("false");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("aborts the old scope so a late response cannot replace the selected directory's checklist", async () => {
    let completeOldRequest!: (response: Response) => void;
    const oldRequest = new Promise<Response>(resolve => { completeOldRequest = resolve; });
    const fetcher = vi.fn((url: string, _options?: RequestInit) => new URL(url, "http://fixture.invalid").searchParams.get("cwd") === project.cwd
      ? oldRequest : Promise.resolve(json(collaboration("/next-project", "queued", "New project task"))));
    vi.stubGlobal("fetch", fetcher);
    const view = render(<SessionPlanStrip {...props} />);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    view.rerender(<SessionPlanStrip {...props} session={{ cwd: "/next-project" }} />);
    expect((await screen.findByRole("listitem")).textContent).toContain("New project task");
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => { completeOldRequest(json(collaboration(project.cwd, "running"))); });
    expect(screen.getByRole("listitem").textContent).toContain("New project task");
    expect(screen.queryByText(/核对端点数据/)).toBeNull();
  });

  it("keeps one refresh queued when a collaboration hint arrives during a read", async () => {
    let finishRead!: (response: Response) => void;
    const pendingRead = new Promise<Response>(resolve => { finishRead = resolve; });
    const fetcher = vi.fn(async () => json(collaboration(project.cwd, "blocked")))
      .mockResolvedValueOnce(json(collaboration(project.cwd, "queued")))
      .mockReturnValueOnce(pendingRead);
    vi.stubGlobal("fetch", fetcher);
    connection.socket = new EventTarget();
    render(<SessionPlanStrip {...props} />);
    expect((await screen.findByRole("listitem")).dataset.status).toBe("queued");

    vi.useFakeTimers();
    const notify = async () => {
      send({ type: "session_updated", sessionId: "worker", updates: { status: "idle" } });
      await vi.advanceTimersByTimeAsync(150);
    };
    await act(notify);
    await act(notify);
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => { finishRead(json(collaboration(project.cwd, "running"))); });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("listitem").dataset.status).toBe("blocked");
  });
});
