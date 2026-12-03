import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResearchPipelinePage } from "../ResearchPipelinePage.js";
import { ResearchPersistentDrawer } from "../ResearchWorkspaceSummary.js";
import { ResearchMainPlanProgress } from "../ResearchPlanProgressBar.js";
import { ResearchTabViewer } from "../ResearchTabViewer.js";
import { summarizePlansForScope } from "../research-plan-topology.js";
import { SplitWorkspaceProvider, useSplitWorkspace } from "../../split/SplitWorkspaceContext.js";
import type { ResearchWorkbenchObservation } from "@blackbelt-technology/pi-dashboard-shared/research-workbench.js";
import type { RouterDecisionRecord } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { CollaborationSnapshot } from "../use-research-collaboration.js";

const { liveState } = vi.hoisted(() => ({ liveState: {
  snapshot: { state: { charter: { objective: "可追溯的阶段任务", revision: 1 }, budget: { maxAttempts: 12 }, claims: [] }, attempts: [], events: [], receipt: null },
  adoption: null, adopted: false, loading: false, refreshing: false, error: null,
  checkedAt: "2026-11-05T09:00:00Z", refresh: vi.fn(), workbench: null as ResearchWorkbenchObservation | null,
  observationStatus: "unavailable", observationError: null, socket: null as EventTarget | null,
} }));
vi.mock("../use-research-loop-live.js", () => ({ useResearchLoopLive: () => liveState }));
vi.mock("@blackbelt-technology/dashboard-plugin-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("@blackbelt-technology/dashboard-plugin-runtime")>(),
  useSessionSubagents: () => new Map(), randomUuid: () => "test-request",
  usePluginSocket: () => liveState.socket, useShellConnectionStatus: () => "connected",
}));

const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const emptyCollaboration = (cwd = "/test/project"): CollaborationSnapshot => ({
  schema: "pi-research-collaboration.v1", cwd, adopted: true, revision: 8,
  currentTenureId: null, currentMainSessionId: null, tenures: [], plans: [], nativeQueue: [],
  limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 32 },
});

function openPlanMenu(board: ReturnType<typeof within>) {
  fireEvent.click(board.getByTestId("research-flow-plan-trigger"));
  return within(board.getByRole("region", { name: "轮次和任务" }));
}

beforeEach(() => {
  window.localStorage.clear(); liveState.workbench = null; liveState.socket = null; liveState.observationStatus = "unavailable";
  vi.stubGlobal("fetch", vi.fn(async url => {
    const cwd = new URL(String(url), "http://fixture.invalid").searchParams.get("cwd") ?? "/test/project";
    return response(String(url).includes("/collaboration") ? emptyCollaboration(cwd) : { data: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("research workspace surfaces", () => {
  it("threads routing, shared evidence and model tiers from collaboration snapshots to the Classic workspace", async () => {
    const state = emptyCollaboration();
    const decidedAt = "2026-12-02T04:00:00.000Z";
    const decision: RouterDecisionRecord = {
      schema: "pi-research-router.v1", decisionId: "route-1", sessionId: "main", decidedAt,
      routerModelObserved: "cliproxy/sqface-deepseek-flash", routerModelRequested: "cliproxy/OC-deepseek-v4.1-flash",
      providerChannel: "sqface", route: "research_dispatch", topology: "open_collaboration", reason: "两组分别复核实验数据",
      fallbackUsed: true, latencyMs: 580, attempts: [
        { model: "cliproxy/OC-deepseek-v4.1-flash", channel: "oc", ok: false, status: 503, latencyMs: 290, error: "http-error" },
        { model: "cliproxy/sqface-deepseek-flash", channel: "sqface", ok: true, status: 200, latencyMs: 290 },
      ],
      restrictions: { noDelegate: false, readOnly: false, exportLimited: false, scope: "none",
        resume: { delegation: false, readOnly: false, export: false } },
      requirePlanGate: true, autoApproveDispatch: false, encourageQueueing: true, confidence: 0.9, suggestedUnits: [],
    };
    state.currentTenureId = "current";
    state.currentMainSessionId = "main";
    state.tenures = [{ id: "current", ordinal: 1, mainSessionId: "main", status: "current", startedAt: "2026-12-02T03:00:00.000Z",
      sessionIds: ["main", "worker"], snapshots: {
        main: { title: "主控会话" },
        worker: { role: "复核员", title: "复核实验数据", modelTier: "commander", requestedModel: "provider/requested-model", parentSessionId: "main" },
      } }];
    state.plans = [{ id: "plan", parentSessionId: "main", tenureId: "current", routerDecision: decision, tasks: [
      { id: "verify", sessionId: "worker", role: "复核员", task: "复核实验数据", status: "running", stage: "2-experiment" },
    ] }];
    state.routerState = { latestDecision: decision, recentDecisions: [decision], policyModels: [], activeChannel: "sqface", totalDecisions: 1 };
    state.blackboard = {
      entries: [{ id: "result", category: "conclusion", title: "对照结果一致", summary: "两次运行的误差在阈值内。",
        evidence: ["results/check.md"], tags: [], authorSessionId: "worker", authorRole: "复核员", source: "report",
        planId: "plan", taskId: "verify", createdAt: decidedAt, updatedAt: decidedAt }],
      counts: { total: 1, conclusion: 1, finding: 0, deadEnd: 0, artifact: 0, openQuestion: 0 }, updatedAt: decidedAt,
    };
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? state : { data: [] })));
    const open = vi.fn();
    render(<ResearchPipelinePage cwd={state.cwd} surface="agents" onOpenArtifact={open} />);
    const board = await screen.findByTestId("research-flow-board");
    fireEvent.click(within(board).getByRole("tab", { name: "黑板 1" }));
    fireEvent.click(within(board).getByRole("button", { name: "check.md" }));
    expect(open).toHaveBeenCalledWith("results/check.md");
    fireEvent.click(within(board).getByRole("tab", { name: "拓扑" }));
    fireEvent.click(within(board).getByRole("button", { name: "旁观路由小模型" }));
    const route = within(board).getByRole("dialog", { name: "旁观路由小模型" });
    expect(route.textContent).toContain("两组分别复核实验数据");
    expect(within(route).getByText("查看尝试 (2)")).toBeTruthy();
    fireEvent.keyDown(route, { key: "Escape" });
    fireEvent.click(within(board).getByRole("button", { name: "Plan1.1 · 复核实验数据" }));
    const configuration = within(board).getByRole("dialog", { name: "复核实验数据" });
    expect(configuration.textContent).toContain("请求模型");
    expect(configuration.textContent).toContain("provider/requested-model");
    expect(within(configuration).getByText("两次运行的误差在阈值内。")).toBeTruthy();
  });

  it("inherits live costs, opens evidence in the editor tab, and jumps through the split workspace", async () => {
    const state = emptyCollaboration();
    state.currentTenureId = "current";
    state.currentMainSessionId = "main";
    state.tenures = [{ id: "current", ordinal: 1, mainSessionId: "main", status: "current", startedAt: "2026-12-02T03:00:00Z",
      sessionIds: ["main", "worker"], snapshots: { main: { title: "研究主会话" }, worker: { title: "项目｜核验报告" } } }];
    state.plans = [{ id: "plan", parentSessionId: "main", tenureId: "current", tasks: [
      { id: "verify", sessionId: "worker", role: "review", task: "核验报告", status: "completed", evidence: ["results/check.md"] },
    ] }];
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? state : { data: [] })));
    const select = vi.fn();
    function TestEditor() {
      const { openResearch, paneState, split } = useSplitWorkspace();
      return <>
        <button type="button" onClick={() => openResearch("agents")}>打开协作</button>
        <output data-testid="active-editor-file">{paneState.openFiles[paneState.activeIndex]?.path}</output>
        <output data-testid="split-mode">{split.mode}</output>
        <ResearchTabViewer cwd={state.cwd} path="research:" kind="text" mimeType="text/plain" size={0} />
      </>;
    }
    const workspace = (cost: number) => <SplitWorkspaceProvider cwd={state.cwd} sessionId="shell" orientation="h"
      sessionCosts={{ main: 64.93, worker: cost }} onSelectSession={select}>
      <SplitWorkspaceProvider cwd={state.cwd} sessionId="main" orientation="h" defaultMode="full">
        <TestEditor />
      </SplitWorkspaceProvider>
    </SplitWorkspaceProvider>;
    const editor = render(workspace(2.87));
    fireEvent.click(screen.getByRole("button", { name: "打开协作" }));
    const board = within(await screen.findByTestId("research-flow-board"));
    const mainCard = within(board.getByRole("button", { name: "Plan1 · 主控 · 研究主会话" }).closest("article")!);
    expect(mainCard.getByText("¥64.93")).toBeTruthy();
    expect(board.getByText("¥2.87")).toBeTruthy();
    editor.rerender(workspace(3.42));
    expect(board.getByText("¥3.42")).toBeTruthy();
    expect(board.queryByText("¥2.87")).toBeNull();
    fireEvent.click(mainCard.getByRole("button", { name: "进入会话 ↗" }));
    expect(select).toHaveBeenLastCalledWith("main");
    expect(screen.getByTestId("split-mode").textContent).toBe("closed");
    fireEvent.click(screen.getByRole("button", { name: "打开协作" }));
    const task = () => board.getByRole("button", { name: "Plan1.1 · 核验报告" });
    fireEvent.click(task());
    fireEvent.click(within(board.getByRole("dialog")).getByRole("button", { name: "进入会话 ↗" }));
    expect(select).toHaveBeenLastCalledWith("worker");
    fireEvent.click(task());
    fireEvent.click(board.getByRole("button", { name: "check.md" }));
    expect(screen.getByTestId("active-editor-file").textContent).toBe("results/check.md");
  });

  it("labels a raw cancelled plan without cancelled task records", () => {
    render(<ResearchMainPlanProgress summary={summarizePlansForScope([
      { id: "raw-cancelled", parentSessionId: "main", status: "cancelled", tasks: [] },
    ])} />);
    const pill = screen.getByTestId("research-main-plan-progress");
    expect(pill.textContent).toContain("已取消");
    expect(pill.textContent).not.toContain("已取消 0");
    expect(within(pill).queryByRole("progressbar")).toBeNull();
  });
  it("shows cancelled branches neutrally in the Plan selector, todo and dispatch queue", async () => {
    const state = emptyCollaboration();
    state.currentTenureId = "current";
    state.currentMainSessionId = "main";
    state.tenures = [{ id: "current", ordinal: 1, mainSessionId: "main", status: "current", startedAt: "2026-11-27T01:00:00Z",
      sessionIds: ["main"], snapshots: { main: { title: "研究主会话" } } }];
    state.plans = [{ id: "mixed", parentSessionId: "main", tenureId: "current", status: "blocked", error: "research-dispatch-cancelled", tasks: [
      { id: "done", role: "review", task: "核验已完成", status: "completed" },
      { id: "unused", role: "review", task: "取消的证据分支", status: "blocked", error: "research-dispatch-cancelled" },
    ] }];
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? state : { data: [] })));
    render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);
    const board = within(await screen.findByTestId("research-flow-board"));
    expect(screen.queryByTestId("research-main-plan-progress")).toBeNull();
    expect(board.getByTestId("research-flow-plan-trigger").textContent).toContain("1/1");
    const plans = openPlanMenu(board);
    expect(plans.getByRole("button", { name: /取消的证据分支/ }).dataset.status).toBe("cancelled");
    fireEvent.click(plans.getByRole("button", { name: "完整待办" }));
    const panel = screen.getByTestId("research-plan-todo-panel");
    const cancelledItem = within(panel).getAllByTestId("research-plan-todo-item").find(item => item.textContent?.includes("取消的证据分支"))!;
    expect(cancelledItem.textContent).toContain("已取消");
    expect(cancelledItem.className).not.toContain("accent-red");
    expect(panel.textContent).not.toContain("全部完成");
    expect(within(panel).queryByRole("tab", { name: /未完成/ })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByTestId("research-open-queue-modal"));
    const queue = screen.getByTestId("research-dispatch-queue-modal");
    expect(within(queue).queryByTestId("research-incomplete-tasks")).toBeNull();
    expect(queue.textContent).toContain("已取消 1");
  });
  it("uses task metadata for unnamed tenure members, queue parents and Plan todo titles", async () => {
    const main = '01a226dc-1111-704e-8621-a44a351fc53d';
    const worker = '01a226dd-3fcd-7583-804a-ba3e3a416eeb';
    const snapshotOnly = '01a226db-18fd-704e-8621-a44a351fc53d';
    const slugOnly = '01a226da-18fd-704e-8621-a44a351fc53d';
    const pooledOnly = '01a226d9-18fd-704e-8621-a44a351fc53d';
    const state = emptyCollaboration();
    state.currentTenureId = 'tenure-2'; state.currentMainSessionId = main;
    state.tenures = [{ id: 'tenure-2', ordinal: 2, mainSessionId: main, status: 'current', startedAt: '2026-11-24T06:00:00.000Z',
      sessionIds: [main, worker, snapshotOnly, slugOnly, pooledOnly], snapshots: {
        [main]: { title: main },
        [worker]: { title: worker, role: 'geometry', parentSessionId: main },
        [snapshotOnly]: { role: 'inputs', task: '会话名建议：Ba 静态输入检查。只写 electronic 目录。', taskId: 'ba-static', parentSessionId: main },
        [slugOnly]: { taskId: 'worker-1', parentSessionId: main },
        [pooledOnly]: { title: pooledOnly, parentSessionId: main },
      } }];
    state.tenures.unshift({ id: 'tenure-1', ordinal: 1, mainSessionId: pooledOnly, status: 'historical', startedAt: '2026-11-23T06:00:00.000Z',
      sessionIds: [pooledOnly], snapshots: { [pooledOnly]: { title: '早期核验会话' } } });
    state.plans = [{ id: 'plan-ba', tenureId: 'tenure-2', parentSessionId: main, tasks: [
      { id: 'ba-neb', role: 'geometry', task: '任务名：Ba 分支 NEB 端点验证。只写 neb 目录。', status: 'blocked', sessionId: worker },
      { id: 'next', role: 'review', task: '验收输入文件', status: 'queued' },
    ] }];
    state.nativeQueue = [
      { id: 'native', parentSessionId: snapshotOnly, role: 'review', task: '核验输入', status: 'queued' },
      { id: 'slug-native', parentSessionId: slugOnly, role: 'review', task: '核验任务', status: 'queued' },
    ];
    vi.stubGlobal('fetch', vi.fn(async url => response(String(url).includes('/collaboration') ? state : { data: [] })));
    const view = render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);

    const board = within(await screen.findByTestId('research-flow-board'));
    expect(board.getByRole('button', { name: /Ba 分支 NEB 端点验证$/ })).toBeTruthy();
    expect(board.getByRole('button', { name: /Ba 静态输入检查$/ })).toBeTruthy();
    expect(board.getByRole('button', { name: /worker-1$/ })).toBeTruthy();
    expect(board.getByRole('button', { name: /早期核验会话$/ })).toBeTruthy();
    expect(view.container.textContent).not.toContain('01a226');
    fireEvent.click(screen.getByTestId('research-open-queue-modal'));
    const modal = screen.getByTestId('research-dispatch-queue-modal');
    expect(modal.textContent).toContain('Ba 分支 NEB 端点验证');
    expect(modal.textContent).toContain('父会话：Ba 静态输入检查');
    expect(modal.textContent).toContain('父会话：worker-1');
    expect(modal.textContent).not.toContain('01a226');
    fireEvent.click(within(modal).getByRole('button', { name: '关闭调度队列弹窗' }));
    fireEvent.click(openPlanMenu(board).getByRole("button", { name: "完整待办" }));
    const todo = screen.getByTestId('research-plan-todo-panel');
    expect(todo.textContent).toContain('Ba 分支 NEB 端点验证');
    expect(todo.textContent).not.toContain('01a226');
  });

  it("defaults to workflow with five tabs, keeps complete aggregation, and offers the agents destination", () => {
    const openAgents = vi.fn();
    render(<ResearchPipelinePage cwd="/test/project" surface="workbench" onOpenAgents={openAgents} />);
    expect(screen.getAllByRole("tab")).toHaveLength(5);
    expect(screen.getByTestId("research-tab-workflow").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("research-tab-teams")).toBeNull();
    expect(screen.queryByRole("button", { name: "智能体协作" })).toBeNull();
    fireEvent.click(screen.getByTestId("research-stage-3-review"));
    expect(screen.getByText("实际阶段 · 未登记")).toBeTruthy();
    expect(screen.getByTestId("research-stage-3-review").getAttribute("aria-current")).toBeNull();
    fireEvent.click(screen.getByTestId("research-tab-all"));
    for (const id of ["research-agent-topology", "research-run-status", "research-overview-and-budget", "research-claims", "research-attempts-ledger"]) expect(screen.getByTestId(id)).toBeTruthy();
    expect(screen.getByTestId("research-tab-overview").textContent).toBe("研究总览");
    expect(screen.getByTestId("research-tab-overview").textContent).not.toContain("¥");
  });

  it("retains an edited stage prompt across hidden panes and a visit to the agents surface", () => {
    const props = { cwd: "/test/project", surface: "workbench" as const };
    const view = render(<ResearchPipelinePage {...props} />);
    fireEvent.click(screen.getByTestId("research-stage-start-1-idea"));
    const prompt = screen.getByPlaceholderText("输入该阶段新智能体的第一条启动 Prompt…");
    fireEvent.change(prompt, { target: { value: "仅整理已存在的材料，并列出待确认问题。" } });
    view.rerender(<ResearchPipelinePage {...props} visible={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(<ResearchPipelinePage {...props} surface="agents" />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    view.rerender(<ResearchPipelinePage {...props} />);
    expect((screen.getByPlaceholderText("输入该阶段新智能体的第一条启动 Prompt…") as HTMLTextAreaElement).value).toBe("仅整理已存在的材料，并列出待确认问题。");
    const fetcher = vi.mocked(globalThis.fetch);
    expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("keeps intake drafts mounted while the closed drawer is absent from accessible navigation", () => {
    const onClose = vi.fn();
    const view = render(<ResearchPersistentDrawer open title="资料接入" onClose={onClose}><input aria-label="接入草稿" defaultValue="initial" /></ResearchPersistentDrawer>);
    fireEvent.change(screen.getByRole("textbox", { name: "接入草稿" }), { target: { value: "edited" } });
    view.rerender(<ResearchPersistentDrawer open={false} title="资料接入" onClose={onClose}><input aria-label="接入草稿" defaultValue="initial" /></ResearchPersistentDrawer>);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(<ResearchPersistentDrawer open title="资料接入" onClose={onClose}><input aria-label="接入草稿" defaultValue="initial" /></ResearchPersistentDrawer>);
    expect((screen.getByRole("textbox", { name: "接入草稿" }) as HTMLInputElement).value).toBe("edited");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("bases the overview default on workspace width and keeps an explicit choice across resizing and remounts", () => {
    let width = 900;
    const originalMeasure = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid !== "research-pipeline") return originalMeasure.call(this);
      return { width, height: 800, top: 0, left: 0, right: width, bottom: 800, x: 0, y: 0, toJSON: () => ({}) };
    });
    const view = render(<ResearchPipelinePage cwd="/width/project" surface="workbench" />);
    expect(screen.queryByRole("complementary", { name: "运行概览" })).toBeNull();
    width = 1200; fireEvent(window, new Event("resize"));
    expect(screen.getByRole("complementary", { name: "运行概览" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起运行概览" }));
    width = 1300; fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("complementary", { name: "运行概览" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "运行概览" }));
    width = 900; fireEvent(window, new Event("resize"));
    expect(screen.getByRole("complementary", { name: "运行概览" })).toBeTruthy();
    view.unmount();
    render(<ResearchPipelinePage cwd="/width/project" surface="workbench" />);
    expect(screen.getByRole("complementary", { name: "运行概览" })).toBeTruthy();
  });

  it("opens the exact collaborator execution even when provenance supplies a different display role", async () => {
    liveState.observationStatus = "current";
    liveState.workbench = {
      schema: "res-workflow.workbench-observation.v1", cwd: "/test/project", adoptionId: "adopt-one", charterHash: `sha256:${"a".repeat(64)}`, revision: `sha256:${"b".repeat(64)}`,
      updatedAt: "2026-11-05T09:00:00Z", heartbeatAt: "2026-11-05T09:00:00Z", coverage: { partial: false, reasons: [], parentSessions: 1, nativeRuns: 0 },
      executions: [{ id: "session-collab", sessionId: "collab", kind: "pi-session", status: "idle" }], relations: [], observedUsage: { responses: 0, inputTokens: 0, outputTokens: 0, inheritedExcluded: 0, metric: "observed-assistant-responses" },
    };
    const provenance = { schema: "pi-research-session.v1", parentSessionId: "parent", creatorSessionId: "parent", creatorAgent: "research_session", role: "experiment", task: "A bounded task", stage: "2-experiment", charterHash: `sha256:${"a".repeat(64)}`, adoptionId: `adopt-${"b".repeat(24)}`, workflowCwd: "/test/project", spawnToken: "spawn-token-1234", createdAt: "2026-11-04T00:00:00Z", origin: "research_session", relation: "dispatch" };
    const collaboration = emptyCollaboration();
    collaboration.currentTenureId = "tenure-one"; collaboration.currentMainSessionId = "parent";
    collaboration.tenures = [{ id: "tenure-one", ordinal: 1, mainSessionId: "parent", status: "current", startedAt: "2026-11-04T00:00:00.000Z",
      sessionIds: ["parent", "collab"], snapshots: { parent: { title: "研究主会话" }, collab: { title: "实验协作者", role: "experiment", parentSessionId: "parent" } } }];
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? collaboration
      : { data: [{ id: "collab", cwd: "/test/project", name: "实验协作者", nameSource: "manual", researchSession: provenance }] })));
    render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);
    const board = within(await screen.findByTestId("research-flow-board"));
    fireEvent.click(within(board.getByRole("button", { name: "实验协作者" }).closest("article")!).getByRole("button", { name: "进入会话 ↗" }));
    expect(screen.getByTestId("research-correction-target").textContent).toContain("发送到会话 collab");
    expect(screen.queryByText("暂无可验证运行记录")).toBeNull();
  });

  it("keeps history separate from the current wave and saves scoped limits and removals", async () => {
    const state = emptyCollaboration();
    state.currentTenureId = "tenure-two"; state.currentMainSessionId = "new-main";
    state.tenures = [
      { id: "tenure-one", ordinal: 1, mainSessionId: "old-main", status: "historical", startedAt: "2026-11-04T00:00:00.000Z", endedAt: "2026-11-05T00:00:00.000Z",
        sessionIds: ["old-main", "old-worker"], snapshots: { "old-main": { title: "上一轮主会话" }, "old-worker": { title: "上一轮协作者", parentSessionId: "old-main" } } },
      { id: "tenure-two", ordinal: 2, mainSessionId: "new-main", status: "current", startedAt: "2026-11-05T00:00:00.000Z",
        sessionIds: ["new-main", "new-worker"], snapshots: { "new-main": { title: "当前主会话" }, "new-worker": { title: "当前协作者", parentSessionId: "new-main" } } },
    ];
    state.plans = [{ id: "queued-plan", tenureId: "tenure-two", parentSessionId: "new-main", tasks: [
      { id: "waiting", role: "experiment", task: "排队中的真实计划任务", status: "queued", waitingReason: "capacity" },
      { id: "done", role: "review", task: "已完成任务", status: "completed" },
    ] }];
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (!String(url).includes("/collaboration")) return response({ data: [] });
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.cwd).toBe("/test/project"); expect(body.expectedRevision).toBe(state.revision);
        if (body.action === "limits") state.limits = { maxMultiAgents: body.maxMultiAgents, maxSubagents: body.maxSubagents };
        else {
          const tenure = state.tenures.find(row => row.id === body.tenureId)!;
          expect(tenure.sessionIds).toContain(body.sessionId);
          tenure.detachedSessionIds = [body.sessionId];
          if (body.sessionId === tenure.mainSessionId) {
            tenure.status = "removed"; state.currentMainSessionId = null; state.currentTenureId = null;
          }
        }
        state.revision++;
      }
      return response(state);
    });
    vi.stubGlobal("fetch", fetcher);
    render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);
    const board = within(await screen.findByTestId("research-flow-board"));
    expect(board.getByRole("button", { name: "Plan1.1 · 排队中的真实计划任务" })).toBeTruthy();
    expect(board.getByRole("button", { name: /当前协作者$/ })).toBeTruthy();
    expect(board.queryByRole("button", { name: "上一轮协作者" })).toBeNull();
    expect(screen.queryByTestId("research-main-plan-progress")).toBeNull();
    const plans = openPlanMenu(board);
    expect(within(plans.getByRole("list", { name: "任务清单" })).getAllByRole("button").map(item => item.dataset.status)).toEqual(["pending", "done"]);
    fireEvent.click(plans.getByRole("button", { name: "完整待办" }));
    expect(screen.getByTestId("research-plan-todo-panel")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭 Plan Todolist" }));
    expect(screen.queryByTestId("research-plan-todo-panel")).toBeNull();

    fireEvent.click(openPlanMenu(board).getByRole("button", { name: /历史批次 1 · 上一轮主会话/ }));
    expect(board.getByRole("button", { name: "上一轮协作者" })).toBeTruthy();
    expect(board.queryByRole("button", { name: /当前协作者$/ })).toBeNull();

    // Queue modal opens on demand from the toolbar button and hides completed tasks.
    expect(screen.getByText("Multi-Agent 1")).toBeTruthy();
    expect(screen.queryByTestId("research-dispatch-queue-modal")).toBeNull();
    fireEvent.click(board.getByRole("button", { name: "队列管理" }));
    const modal = screen.getByTestId("research-dispatch-queue-modal");
    expect(within(modal).getByText("排队中的真实计划任务")).toBeTruthy();
    expect(within(modal).getByText("等待并发槽位")).toBeTruthy();
    expect(within(modal).queryByText("已完成任务")).toBeNull();
    fireEvent.click(within(modal).getByRole("button", { name: "关闭调度队列弹窗" }));
    expect(screen.queryByTestId("research-dispatch-queue-modal")).toBeNull();

    const multiInput = screen.getByLabelText("Multi-Agent 并发数") as HTMLInputElement;
    const subInput = screen.getByLabelText("Subagent 并发数") as HTMLInputElement;
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    fireEvent.change(multiInput, { target: { value: "2" } });
    fireEvent.change(subInput, { target: { value: "1" } });
    fireEvent.blur(subInput);
    await waitFor(() => expect(state.limits).toEqual({ maxMultiAgents: 2, maxSubagents: 1 }));
    await waitFor(() => expect(multiInput.disabled).toBe(false));
    fireEvent.click(board.getByRole("button", { name: "上一轮协作者" }));
    fireEvent.click(board.getByRole("button", { name: "解除协作关联" }));
    expect(screen.getByRole("group", { name: "确认移除节点" }).textContent).toContain("上一轮协作者");
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(board.queryByRole("button", { name: "上一轮协作者" })).toBeNull());
    fireEvent.click(openPlanMenu(board).getByRole("button", { name: /^Plan1 ·/ }));
    expect(board.getByRole("button", { name: /当前协作者$/ })).toBeTruthy();
    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toEqual([
      { cwd: "/test/project", expectedRevision: 8, action: "limits", maxMultiAgents: 2, maxSubagents: 1 },
      { cwd: "/test/project", expectedRevision: 9, action: "detach", tenureId: "tenure-one", sessionId: "old-worker" },
    ]);
    fireEvent.click(board.getByRole("button", { name: "Plan1 · 主控 · 当前主会话" }));
    fireEvent.click(board.getByRole("button", { name: "解除协作关联" }));
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(board.getByRole("button", { name: "主控 · 等待绑定主会话" })).toBeTruthy());
  });

  it("opens the selected historical session when a newer session has the same role", async () => {
    const state = emptyCollaboration();
    state.tenures = [{ id: "old-round", ordinal: 1, mainSessionId: "old-main", status: "historical", startedAt: "2026-11-04T00:00:00.000Z", endedAt: "2026-11-05T00:00:00.000Z",
      sessionIds: ["old-main", "old-worker"], snapshots: { "old-main": { title: "原主任期" }, "old-worker": { title: "原实验会话", role: "experiment", parentSessionId: "old-main" } } }];
    liveState.observationStatus = "current";
    liveState.workbench = {
      schema: "res-workflow.workbench-observation.v1", cwd: state.cwd, adoptionId: "adopt-one", charterHash: `sha256:${"a".repeat(64)}`, revision: `sha256:${"b".repeat(64)}`,
      updatedAt: "2026-11-06T09:00:00.000Z", heartbeatAt: "2026-11-06T09:00:00.000Z", coverage: { partial: true, reasons: [], parentSessions: 1, nativeRuns: 0 },
      executions: [{ id: "session-new-worker", sessionId: "new-worker", kind: "pi-session", role: "experiment", status: "idle" }], relations: [],
      observedUsage: { responses: 0, inputTokens: 0, outputTokens: 0, inheritedExcluded: 0, metric: "observed-assistant-responses" },
    };
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? state : { data: [] })));
    render(<ResearchPipelinePage cwd={state.cwd} surface="agents" />);
    const board = within(await screen.findByTestId("research-flow-board"));
    fireEvent.click(openPlanMenu(board).getByRole("button", { name: /历史批次 1 · 原主任期/ }));
    fireEvent.click(within(board.getByRole("button", { name: "原实验会话" }).closest("article")!).getByRole("button", { name: "进入会话 ↗" }));
    expect(screen.getByTestId("research-correction-target").textContent).toContain("发送到会话 old-worker");
  });

  it("refreshes a newly dispatched child from the registration event before the fallback poll", async () => {
    liveState.socket = new EventTarget();
    const state = emptyCollaboration();
    state.currentTenureId = "tenure-one"; state.currentMainSessionId = "main";
    state.tenures = [{ id: "tenure-one", ordinal: 1, mainSessionId: "main", status: "current", startedAt: "2026-11-05T00:00:00.000Z",
      sessionIds: ["main"], snapshots: { main: { title: "研究主会话" } } }];
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? state : { data: [] })));
    render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);
    const board = within(await screen.findByTestId("research-flow-board"));
    expect(board.getByRole("button", { name: "主控 · 研究主会话" })).toBeTruthy();
    expect(board.getByText("待派发首轮研究计划")).toBeTruthy();
    state.tenures[0]!.sessionIds.push("registered-worker");
    state.tenures[0]!.snapshots["registered-worker"] = { title: "刚注册的协作者", parentSessionId: "main" };
    state.revision++;
    act(() => liveState.socket!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
      type: "session_added", session: { id: "registered-worker", cwd: "/test/project" },
    }) })));
    await waitFor(() => expect(board.getByRole("button", { name: "刚注册的协作者" })).toBeTruthy(), { timeout: 1500 });
  });

  it("lets operators start, reorder Multi-Agent queue tasks and reorder Subagent queues", async () => {
    const state = emptyCollaboration();
    state.currentTenureId = "tenure-1";
    state.currentMainSessionId = "main-1";
    state.tenures = [{
      id: "tenure-1",
      ordinal: 1,
      mainSessionId: "main-1",
      status: "current",
      startedAt: "2026-11-24T06:00:00.000Z",
      sessionIds: ["main-1"],
      snapshots: { "main-1": { title: "研究主会话" } },
    }];
    state.plans = [{
      id: "plan-1",
      tenureId: "tenure-1",
      parentSessionId: "main-1",
      revision: 3,
      schedulingPaused: false,
      tasks: [
        { id: "t-done", role: "lit", task: "已完成", status: "completed", queueRank: 0 },
        { id: "t-first", role: "theory", task: "排队第一", status: "queued", waitingReason: "capacity", queueRank: 1, dependsOn: ["t-done"] },
        { id: "t-second", role: "experiment", task: "排队第二", status: "queued", waitingReason: "capacity", queueRank: 2, dependsOn: ["t-done"] },
      ],
    }];
    state.nativeQueue = [
      { id: "n-1", parentSessionId: "main-1", tenureId: "tenure-1", role: "worker-a", task: "首个子任务", status: "queued", rank: 1, queueReason: "subagent-capacity" },
      { id: "n-2", parentSessionId: "main-1", tenureId: "tenure-1", role: "worker-b", task: "第二个子任务", status: "queued", rank: 2, queueReason: "subagent-capacity" },
    ];
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (!String(url).includes("/collaboration")) return response({ data: [] });
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        state.revision++;
        if (body.action === "start") {
          return response({ ...state, queueAction: { startResult: { planId: "plan-1", taskId: body.taskId, status: "running" } } });
        }
      }
      return response(state);
    }));

    render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);
    await waitFor(() => expect(screen.getByTestId("research-open-queue-modal")).toBeTruthy());
    fireEvent.click(screen.getByTestId("research-open-queue-modal"));
    const modal = screen.getByTestId("research-dispatch-queue-modal");
    expect(within(modal).getByTestId("research-multi-agent-queue")).toBeTruthy();
    expect(within(modal).getByTestId("research-subagent-queue")).toBeTruthy();

    fireEvent.click(within(modal).getByRole("button", { name: "插队启动 experiment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      cwd: "/test/project",
      expectedRevision: 8,
      action: "start",
      sessionId: "main-1",
      planId: "plan-1",
      taskId: "t-second",
      queueRevision: 3,
    });
    expect(within(modal).getByText(/已插队并立即启动/)).toBeTruthy();

    fireEvent.click(within(modal).getByRole("button", { name: "置顶 experiment" }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({
      cwd: "/test/project",
      expectedRevision: 9,
      action: "reorder",
      sessionId: "main-1",
      planId: "plan-1",
      taskIds: ["t-second", "t-first"],
      queueRevision: 3,
    });

    fireEvent.click(within(modal).getByRole("button", { name: "置顶 Subagent worker-b" }));
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]).toEqual({
      cwd: "/test/project",
      expectedRevision: 10,
      action: "native-reorder",
      sessionId: "main-1",
      taskIds: ["n-2", "n-1"],
    });
  });

  it("opens the full Plan Todolist from the topology selector, filters tasks, maximizes, and jumps to session detail", async () => {
    const state = emptyCollaboration();
    state.currentTenureId = "tenure-2";
    state.currentMainSessionId = "main-2";
    state.tenures = [{
      id: "tenure-2",
      ordinal: 2,
      mainSessionId: "main-2",
      status: "current",
      startedAt: "2026-11-27T01:00:00.000Z",
      sessionIds: ["main-2", "s-sn", "s-sb", "s-sb5"],
      snapshots: {
        "main-2": { title: "07-数据分析后处理" },
        "s-sn": { title: "Na4Sn3F10｜验收", role: "audit-sn", status: "idle", parentSessionId: "main-2" },
        "s-sb": { title: "NaSbF4｜验收", role: "audit-sb", status: "idle", parentSessionId: "main-2" },
        "s-sb5": { title: "Na3Sb5F18｜验收", role: "audit-sb-five", status: "idle", parentSessionId: "main-2" },
      },
    }];
    state.plans = [{
      id: "plan-three",
      clientPlanId: "session06-three-fluorides",
      tenureId: "tenure-2",
      parentSessionId: "main-2",
      status: "blocked",
      tasks: [
        { id: "sn", role: "audit-sn", task: "Sn audit", status: "blocked", sessionId: "s-sn", summary: "抽核脚本执行被拦截" },
        { id: "sb", role: "audit-sb", task: "Sb audit", status: "completed", sessionId: "s-sb" },
        { id: "sb5", role: "audit-sb-five", task: "Sb5 audit", status: "completed", sessionId: "s-sb5" },
      ],
    }];
    vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/collaboration") ? state : { data: [] })));
    render(<ResearchPipelinePage cwd="/test/project" surface="agents" />);
    const board = within(await screen.findByTestId("research-flow-board"));
    expect(screen.queryByTestId("research-main-plan-progress")).toBeNull();
    expect(screen.queryByTestId("canvas-plan-open-todo")).toBeNull();
    fireEvent.click(openPlanMenu(board).getByRole("button", { name: "完整待办" }));

    const panel = screen.getByTestId("research-plan-todo-panel");
    expect(within(panel).getAllByTestId("research-plan-todo-item")).toHaveLength(3);
    // Compact one-line checklist by default: full task prompt stays collapsed until clicked.
    expect(panel.textContent).toContain("Na4Sn3F10｜验收");
    expect(panel.textContent).toContain("受阻");
    expect(panel.textContent).toContain("抽核脚本执行被拦截");
    expect(within(panel).queryByTestId("research-plan-todo-detail")).toBeNull();

    // Expand one item to inspect full instruction, role and summary.
    fireEvent.click(within(panel).getByRole("button", { name: /Na4Sn3F10｜验收/ }));
    const detail = within(panel).getByTestId("research-plan-todo-detail");
    expect(detail.textContent).toContain("audit-sn");
    expect(detail.textContent).toContain("Sn audit");

    // Maximize toggle works just like Speed & Billing floating panel
    expect(panel.getAttribute("data-maximized")).toBe("false");
    fireEvent.click(within(panel).getByRole("button", { name: "最大化 Plan Todolist" }));
    expect(panel.getAttribute("data-maximized")).toBe("true");

    // Filter tab isolates unfinished tasks
    fireEvent.click(within(panel).getByRole("tab", { name: /未完成/ }));
    expect(within(panel).getAllByTestId("research-plan-todo-item")).toHaveLength(1);
    expect(within(panel).getByTestId("research-plan-todo-item").textContent).toContain("Na4Sn3F10｜验收");

    // Jump straight from Todolist item to session detail
    fireEvent.click(within(panel).getByRole("button", { name: "查看会话详情" }));
    expect(screen.queryByTestId("research-plan-todo-panel")).toBeNull();
    expect(screen.getByTestId("research-correction-target").textContent).toContain("发送到会话 s-sn");
  });
});
