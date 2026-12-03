import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchPipelinePage } from "../components/research/ResearchPipelinePage.js";
import type { CollaborationSnapshot } from "../components/research/use-research-collaboration.js";
vi.mock("@blackbelt-technology/dashboard-plugin-runtime", () => ({ useSessionSubagents: () => new Map(), randomUuid: () => "fixture-request-id", usePluginSocket: () => null, useShellConnectionStatus: () => "connected" }));
const CWD = "/research-project";
const charter = { objective: "验证科学记录与执行观测分别更新", successCriteria: ["有可追溯证据"], revision: 1 };
const state = { charter, phase: 2, claims: [] as unknown[] };
const adoption = { id: "adoption-1", cwd: CWD, status: "confirmed", createdAt: "2026-10-30T00:00:00.000Z", updatedAt: "2026-10-30T00:00:00.000Z", partial: false, progress: { files: 1, sessions: 0, bytes: 1 }, sources: [], skipped: [], charterHash: `sha256:${"0".repeat(64)}` };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fakeApi({ initialState = state as unknown, events = [] as unknown[], adopted = false, observed = undefined as unknown,
  collaboration }: { initialState?: unknown; events?: unknown[]; adopted?: boolean; observed?: unknown; collaboration?: CollaborationSnapshot } = {}) {
  let currentState = initialState, observation = observed, denied = false;
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path === "/api/res-workflow") return denied ? json({ error: "forbidden" }, 403) : json({ cwd: CWD, adopted, adoption: adopted ? adoption : null, research: { "state.json": typeof currentState === "string" ? currentState : JSON.stringify(currentState), "ledger.jsonl": "", "events.jsonl": events.map(row => JSON.stringify(row)).join("\n"), "auto-run.json": null } });
    if (path.endsWith("/collaboration") && collaboration) return json(collaboration);
    if (path.endsWith("/workbench-sync")) return observation ? json(observation) : json({ error: "unavailable" }, 503);
    if (path.endsWith("/science/instances")) return json({ availability: "ready", instances: [] });
    return json({ error: "unavailable" }, 503);
  });
  vi.stubGlobal("fetch", fetcher); return { fetcher, setState: (next: unknown) => { currentState = next; }, setObservation: (next: unknown) => { observation = next; }, deny: () => { denied = true; } };
}
async function flush() { await vi.waitFor(() => expect(screen.queryByText("正在加载研究状态…")).toBeNull()); }
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("ResearchPipelinePage formal science and actual executions", () => {
  it("keeps the progress strip on workflow and gives teams a single closed Plan selector", async () => {
    fakeApi({ adopted: true, collaboration: {
      schema: "pi-research-collaboration.v1", cwd: CWD, adopted: true, revision: 1,
      currentMainSessionId: "main", currentTenureId: "tenure", nativeQueue: [],
      limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 8 },
      tenures: [{ id: "tenure", ordinal: 1, mainSessionId: "main", status: "current", startedAt: "2026-10-30T00:00:00Z",
        sessionIds: ["main", "worker"], snapshots: { worker: { title: "Na掺杂空位｜核对端点数据" } } }],
      plans: [
        { id: "older", parentSessionId: "main", tenureId: "tenure", createdAt: "2026-10-31T00:00:00Z", status: "completed",
          tasks: [{ id: "read", role: "review", task: "Na掺杂空位｜收集资料", status: "completed" }] },
        { id: "latest", parentSessionId: "main", tenureId: "tenure", createdAt: "2026-11-01T00:00:00Z", status: "running",
          tasks: [{ id: "check", role: "review", task: "Verify the raw endpoint data", sessionId: "worker", status: "running" },
            { id: "report", role: "review", task: "Na掺杂空位｜编写报告", status: "queued" }] },
        { id: "nested", parentSessionId: "worker", tenureId: "tenure", createdAt: "2026-11-02T00:00:00Z",
          tasks: [{ id: "child", role: "review", task: "检查子任务", status: "running" }] },
      ],
    } });
    render(<ResearchPipelinePage cwd={CWD} />);
    fireEvent.click(await screen.findByTestId("research-tab-workflow"));
    const strip = await screen.findByTestId("research-main-plan-progress");
    const plan = within(strip);
    expect(plan.getByRole("button", { name: "Plan2 0/2" }).getAttribute("aria-pressed")).toBe("true");
    expect(plan.queryByRole("button", { name: /Plan3/ })).toBeNull();
    expect(plan.getByRole("list").textContent).not.toContain("Na掺杂空位");
    fireEvent.click(plan.getByRole("button", { name: /编写报告/ }));
    expect(within(screen.getByTestId("research-plan-todo-panel")).getByTestId("research-plan-todo-detail").textContent).toContain("编写报告");
    fireEvent.click(screen.getByRole("button", { name: "关闭 Plan Todolist" }));

    const olderWave = plan.getByRole("button", { name: "Plan1 1/1" });
    olderWave.focus();
    fireEvent.click(olderWave);
    expect(document.activeElement).toBe(olderWave);
    expect(plan.getByRole("listitem").dataset.status).toBe("completed");
    expect(plan.getByRole("list").textContent).toContain("收集资料");
    fireEvent.click(plan.getByRole("button", { name: "完整待办" }));
    expect(screen.getByTestId("research-plan-todo-panel").textContent).toContain("收集资料");
    fireEvent.click(screen.getByRole("button", { name: "关闭 Plan Todolist" }));

    fireEvent.click(screen.getByTestId("research-tab-teams"));
    expect(screen.queryByTestId("research-main-plan-progress")).toBeNull();
    const board = within(await screen.findByTestId("research-flow-board"));
    const trigger = board.getByTestId("research-flow-plan-trigger");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    fireEvent.click(within(board.getByRole("region", { name: "轮次和任务" })).getByRole("button", { name: /^Plan2 ·/ }));
    fireEvent.click(trigger);
    fireEvent.click(within(board.getByRole("region", { name: "轮次和任务" })).getByRole("button", { name: "Plan2.2 · 编写报告" }));
    expect(board.getByRole("button", { name: "Plan2.2 · 编写报告" }).closest("article")?.dataset.highlight).toBe("lit");
    expect(board.queryByRole("region", { name: "轮次和任务" })).toBeNull();
    expect(screen.queryByTestId("research-plan-todo-panel")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.click(board.getByRole("button", { name: "完整待办" }));
    expect(screen.getByTestId("research-plan-todo-panel").textContent).toContain("编写报告");
  });

  it("renders the Wave Flow Board in the full-page teams tab", async () => {
    fakeApi({ collaboration: {
      schema: "pi-research-collaboration.v1", cwd: CWD, adopted: true, revision: 1,
      currentMainSessionId: null, currentTenureId: null, tenures: [], plans: [], nativeQueue: [],
      limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 8 },
    } });
    render(<ResearchPipelinePage cwd={CWD} />);
    await flush();
    fireEvent.click(screen.getByTestId("research-tab-teams"));
    const board = await screen.findByTestId("research-flow-board");
    expect(within(board).getByRole("tab", { name: "拓扑" }).getAttribute("aria-selected")).toBe("true");
    expect(within(board).getByText("待派发首轮研究计划")).toBeTruthy();
    expect(screen.queryByTestId("research-canvas-viewport")).toBeNull();
  });
  it("shows an unknown actual stage without filling default actors, models or a schematic workflow", async () => {
    fakeApi(); render(<ResearchPipelinePage cwd={CWD} />); await flush();
    expect(screen.getByTestId("research-current-stage").textContent).toBe("尚未登记研究阶段");
    expect(screen.queryAllByTestId("role-status")).toHaveLength(0); expect(screen.queryAllByTestId("research-agent-node")).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/astra\(high\)|glm-5|deepseek-v4/); expect(screen.queryByText("默认显示")).toBeNull();
    expect(screen.queryByTestId("research-live-activity")).toBeNull();
  });
  it("keeps explicit workflow steps and stage browsing functional without marking prior stages complete", async () => {
    fakeApi({ events: [{ kind: "run-registered", detail: { runId: "actual-run", charterRevision: 1 } }, { kind: "stage-enter", detail: { runId: "actual-run", stage: "2-experiment", sourceSeq: 1 } }, { kind: "run-step", detail: { runId: "actual-run", key: "real-step", agent: "research-numerics", stage: "2-experiment", status: "completed", observedModel: "actual/model", summary: "真实结果" } }] });
    render(<ResearchPipelinePage cwd={CWD} />); await flush(); expect(screen.getByTestId("research-current-stage").textContent).toBe("实验与验证");
    expect(screen.queryAllByTestId("research-agent-node")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("research-workflow-step-fallback").querySelector("[role=button]")!);
    expect(screen.getAllByTestId("research-workflow-step-record")).toHaveLength(1); expect(screen.getByText("记录模型：actual/model")).toBeTruthy();
    expect(screen.getByTestId("research-stage-2-experiment").closest("ol")?.textContent).not.toContain("已完成"); fireEvent.click(screen.getByTestId("research-stage-3-review")); expect(screen.queryAllByTestId("research-workflow-step-record")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "跟随当前实际记录" })); expect(screen.getByTestId("research-workflow-step-fallback")).toBeTruthy();
  });
  it("shows every claim gate independently and exposes only safe evidence in the same pane", async () => {
    const open = vi.fn(); fakeApi({ initialState: { ...state, claims: [{ id: "accepted", statement: "one fact", status: "supported", acceptance: { verdict: "accepted", counterexample: { status: "completed" } }, publication: { authorized: true } }, { id: "blocked", statement: "still unresolved", status: "proposed", evidence: ["runs/result.csv", "../secret"], acceptance: { verdict: "blocked", diagnostics: ["second family missing"] } }] }, events: [{ kind: "review-gate", detail: { verdict: "blocked", diagnostics: ["review not complete"] } }] });
    render(<ResearchPipelinePage cwd={CWD} onOpenArtifact={open} />); await flush(); expect(screen.getAllByTestId("research-claim-gate")).toHaveLength(2);
    expect(screen.getByText(/1 \/ 2 条主张/)).toBeTruthy(); expect(screen.getByText("second family missing")).toBeTruthy(); expect(screen.getByText("review not complete")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "runs/result.csv" })); expect(open).toHaveBeenCalledWith("runs/result.csv"); expect(screen.queryByText("../secret")).toBeNull();
    expect(within(screen.getByTestId("research-claims")).getByText("发表授权：已授权（非实际发表）")).toBeTruthy();
  });
  it("does not call an adopted directory unstarted and prepares continuation after checking current tasks", async () => {
    fakeApi({ adopted: true }); render(<ResearchPipelinePage cwd={CWD} />); await flush();
    expect(screen.getByTestId("research-current-stage").textContent).toBe("已接入，研究阶段尚未登记"); expect(screen.queryByText("已接入，尚未启动研究")).toBeNull();
    expect(screen.getByTestId("research-continue-choice").getAttribute("aria-pressed")).toBe("true");
  });
  it("refreshes formal claims and clears them after a directory denial while preserving honest errors", async () => {
    const api = fakeApi(); render(<ResearchPipelinePage cwd={CWD} />); await flush(); api.setState({ ...state, claims: [{ id: "new", statement: "new recorded claim", status: "proposed" }] });
    fireEvent.click(screen.getByRole("button", { name: /^刷新$/ })); expect(await screen.findByText("new recorded claim")).toBeTruthy();
    api.deny(); fireEvent.click(screen.getByRole("button", { name: /^刷新$/ })); expect(await screen.findByText(/无权读取科研记录/)).toBeTruthy(); expect(screen.queryByText("new recorded claim")).toBeNull();
  });
});
