import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchFlowBoard } from "../ResearchFlowBoard.js";
import { projectResearch, type ResearchExecution } from "../research-projection.js";
import type { CollaborationSnapshot, SupervisionSnapshot } from "../use-research-collaboration.js";

const headline = "已有端点可比性盘点与历史实验测量条件的详细复核";
const fullTitle = `Na 掺杂空位 | ${headline}`;
const snapshot: CollaborationSnapshot = {
  schema: "pi-research-collaboration.v1", cwd: "/project", adopted: true, revision: 1,
  currentMainSessionId: "main", currentTenureId: "current",
  limits: { maxMultiAgents: 4, maxSubagents: 3 }, limitMaximums: { maxMultiAgents: 8, maxSubagents: 8 },
  tenures: [{ id: "current", ordinal: 1, status: "current", mainSessionId: "main", startedAt: "2026-12-01T00:00:00Z",
    sessionIds: ["main", "test", "survey", "child"], snapshots: {
      main: { title: "研究主线", model: "provider/lead-model" },
      test: { title: fullTitle, model: "provider/live-model" },
    } }],
  plans: [
    { id: "older-wave", tenureId: "current", parentSessionId: "main", createdAt: "2026-12-01T12:00:00Z", tasks: [
      { id: "archive", task: "归档样品", role: "researcher", status: "completed" },
    ] },
    { id: "wave", tenureId: "current", parentSessionId: "main", createdAt: "2026-12-02T00:00:00Z", tasks: [
      { id: "accept", task: "复核结论", role: "reviewer", status: "queued", dependsOn: ["test", "survey"], waitingReason: "dependencies" },
      { id: "test", task: `${fullTitle}。核对原始数据。`, role: "reviewer", sessionId: "test", status: "running",
        resultSummary: "误差在阈值内。", evidence: ["results/check.md", "../private.md"] },
      { id: "survey", task: "补全样本记录", role: "researcher", sessionId: "survey", status: "running" },
    ] },
    { id: "nested", tenureId: "current", parentSessionId: "test", tasks: [
      { id: "child", task: "检查校准日志", role: "reviewer", sessionId: "child", status: "running" },
    ] },
  ],
  nativeQueue: [],
  blackboard: {
    entries: [{ id: "finding", title: "方法已复核", summary: "三组均复现。", authorSessionId: "test", authorRole: "reviewer",
      planId: "wave", taskId: "test", category: "finding", source: "explicit", tags: [], evidence: ["results/note.md", "results/check.md"],
      createdAt: "2026-12-02T08:00:00Z", updatedAt: "2026-12-02T08:00:00Z" }],
    counts: { total: 1, conclusion: 0, finding: 1, deadEnd: 0, artifact: 0, openQuestion: 0 }, updatedAt: "2026-12-02T08:00:00Z",
  },
  communications: [{ id: "peer", from: "test", to: "survey", kind: "reply", edgeKind: "peer", summary: "请查看曲线。",
    sourcePlanId: "wave", sourceTaskId: "test", targetPlanId: "wave", targetTaskId: "survey",
    createdAt: "2026-12-02T08:00:00Z", evidence: ["results/curve.csv"] }],
};
const history: CollaborationSnapshot["nativeQueue"] = Array.from({ length: 120 }, (_, index) => ({
  id: `history-${index}`, parentSessionId: "main", task: `历史任务 ${index + 1}`, status: "released",
  releasedAt: new Date(Date.UTC(2026, 11, 2, 0, index)).toISOString(),
}));

function renderBoard(data = snapshot, executions: ResearchExecution[] = []) {
  const projection = { ...projectResearch({ state: null, attempts: [], events: [], receipt: null }), executions };
  const onOpenSession = vi.fn();
  const onOpenFile = vi.fn();
  const onOpenTodo = vi.fn();
  const onRemoveSession = vi.fn();
  const view = render(<ResearchFlowBoard snapshot={data} projection={projection} sessionTitles={{}}
    sessionCosts={{ test: 2.87, main: 64.93, survey: 0 }}
    onOpenSession={onOpenSession} onOpenFile={onOpenFile} onOpenTodo={onOpenTodo} onRemoveSession={onRemoveSession} />);
  return { ...view, onOpenSession, onOpenFile, onOpenTodo, onRemoveSession };
}

const planTrigger = () => screen.getByTestId("research-flow-plan-trigger");
function openPlans() {
  fireEvent.click(planTrigger());
  return within(screen.getByRole("region", { name: "轮次和任务" }));
}
const card = (name: string) => screen.getByRole("button", { name }).closest("article")!;
const taskName = `Plan2.2 · ${headline}`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ResearchFlowBoard", () => {
  it("persists exactly three layouts and routes a single external Observer into every visible Plan", () => {
    const { container, unmount } = renderBoard();
    const board = screen.getByTestId("research-flow-board");
    expect(board.dataset.layout).toBe("lr");
    const layoutButtons = within(screen.getByRole("group", { name: "拓扑布局" }));
    expect(layoutButtons.getAllByRole("button").map(button => button.textContent)).toEqual([
      "左→右 DAG", "上→下因果 DAG", "角色 × 阶段泳道",
    ]);
    expect(board.textContent).not.toContain("层级树");
    expect(container.querySelectorAll('[data-flow-edge="route"]')).toHaveLength(1);
    fireEvent.click(openPlans().getByRole("button", { name: "全部轮次全景" }));
    expect(planTrigger().textContent).toContain("全部轮次全景 (Plan1–2)");
    for (const [mode, label] of [["lr", "左→右 DAG"], ["tb", "上→下因果 DAG"], ["lanes", "角色 × 阶段泳道"]] as const) {
      fireEvent.click(layoutButtons.getByRole("button", { name: label }));
      expect(board.dataset.layout).toBe(mode);
      const router = container.querySelectorAll<HTMLElement>("[data-flow-router]");
      const frames = [...container.querySelectorAll<HTMLElement>("[data-plan-frame]")];
      const zone = router[0]!.closest<HTMLElement>("[data-flow-routing-zone]")!;
      expect(router).toHaveLength(1);
      expect(router[0]!.closest("[data-plan-frame]")).toBeNull();
      expect(frames).toHaveLength(2);
      expect(frames.every(frame => mode === "tb"
        ? parseFloat(zone.style.top) + parseFloat(zone.style.height) <= parseFloat(frame.style.top)
        : parseFloat(zone.style.left) + parseFloat(zone.style.width) <= parseFloat(frame.style.left))).toBe(true);
      const routes = [...container.querySelectorAll('[data-flow-edge="route"]')];
      expect(routes).toHaveLength(frames.length);
      expect(routes.map(wire => wire.getAttribute("data-to"))).toEqual(frames.map(frame => frame.querySelector("[data-flow-main]")?.getAttribute("data-flow-node")));
      expect(routes.every(wire => wire.getAttribute("d")?.includes("C") && wire.hasAttribute("marker-end"))).toBe(true);
      if (mode === "lanes") {
        expect(frames[0]!.style.top).toBe(frames[1]!.style.top);
        expect(frames[0]!.style.left).not.toBe(frames[1]!.style.left);
        expect(routes[1]!.getAttribute("d")).toContain("H");
      }
      expect(screen.getByRole("button", { name: "缩略图" })).toBeTruthy();
    }
    expect(localStorage.getItem("pi-research:topology-layout")).toBe("lanes");
    unmount();
    renderBoard();
    expect(screen.getByTestId("research-flow-board").dataset.layout).toBe("lanes");
  });

  it("focuses the exact Panorama copy when a worker session appears in two Plans", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1024, 600));
    const old = snapshot.plans[0]!;
    const { container } = renderBoard({
      ...snapshot,
      plans: [{ ...old, tasks: [{ ...old.tasks[0]!, sessionId: "test" }] }, ...snapshot.plans.slice(1)],
      communications: [{ id: "nested-peer", from: "child", to: "test", kind: "reply", edgeKind: "peer",
        sourcePlanId: "nested", sourceTaskId: "child", targetPlanId: "older-wave", targetTaskId: "archive",
        summary: "校准日志已归档。", createdAt: "2026-12-02T08:00:00Z" }],
    });
    fireEvent.click(openPlans().getByRole("button", { name: "全部轮次全景" }));
    const earlier = card("Plan1.1.1 · 检查校准日志");
    const later = card("Plan2.2.1 · 检查校准日志");
    expect(earlier.dataset.flowNode).not.toBe(later.dataset.flowNode);
    fireEvent.click(openPlans().getByRole("button", { name: "Plan1.1.1 · 检查校准日志" }));
    expect(earlier.dataset.highlight).toBe("lit");
    expect(later.dataset.highlight).toBe("dim");
    expect(container.querySelector('[data-flow-edge="peer"]')?.getAttribute("data-from")).toBe(earlier.dataset.flowNode);
  });

  it("shows four live lines with cost, status language, and working child and session controls", () => {
    const { onOpenSession } = renderBoard({ ...snapshot, nativeQueue: history });
    const agent = card(taskName);
    const lines = Array.from(agent.querySelectorAll(".flow-card-line"), line => line.textContent);
    expect(lines).toEqual([
      `${taskName}↗`, "代码审查running", "live-model¥2.87", expect.stringContaining("Multi-Agent"),
    ]);
    expect(card("Plan2.1 · 复核结论").querySelector(".flow-cost")?.textContent).toBe("—");
    expect(within(card("Plan2.3 · 补全样本记录")).getByText("¥0.00")).toBeTruthy();
    const language = screen.getByRole("button", { name: "EN / 中文" });
    fireEvent.click(language);
    expect(within(agent).getByText("运行中")).toBeTruthy();
    const childToggle = within(agent).getByRole("button", { name: /\+1 下级/ });
    const childName = "Plan2.2.1 · 检查校准日志";
    fireEvent.click(childToggle);
    expect(screen.queryByRole("button", { name: childName })).toBeNull();
    fireEvent.click(childToggle);
    fireEvent.click(within(card(childName)).getByRole("button", { name: "进入会话 ↗" }));
    expect(onOpenSession).toHaveBeenCalledWith("child");
    expect(within(card("Plan2 · 主控 · 研究主线")).getByRole("button", { name: "subagent ×120" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the bounded detail drawer with Plan ID, scope, evidence, session and detach actions", () => {
    const { onOpenFile, onOpenSession, onRemoveSession } = renderBoard();
    const opener = screen.getByRole("button", { name: taskName });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: headline });
    expect(dialog.parentElement?.classList.contains("flow-workspace")).toBe(true);
    const detail = within(dialog);
    expect(detail.getByText("Plan2.2")).toBeTruthy();
    expect(detail.getByText(`${fullTitle}。核对原始数据。`)).toBeTruthy();
    expect(detail.getByText("误差在阈值内。")).toBeTruthy();
    expect(detail.getByText("¥2.87")).toBeTruthy();
    expect(detail.getByText("provider/live-model")).toBeTruthy();
    expect(detail.getByText("会话 ID").nextElementSibling?.textContent).toBe("test");
    expect(detail.getByText(/检查校准日志/)).toBeTruthy();
    expect(detail.getByText(/请查看曲线/)).toBeTruthy();
    expect(detail.queryByText("private.md")).toBeNull();
    expect(detail.getAllByRole("button", { name: "check.md" })).toHaveLength(1);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    fireEvent.click(opener);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "note.md" }));
    expect(onOpenFile).toHaveBeenCalledWith("results/note.md");
    fireEvent.click(opener);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "进入会话 ↗" }));
    expect(onOpenSession).toHaveBeenCalledWith("test");
    fireEvent.click(opener);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "解除协作关联" }));
    expect(onRemoveSession).toHaveBeenCalledWith("current", "test", headline);
  });

  it("keeps active and historical Subagents collapsed by default and caps the visible history per parent", () => {
    const { container } = renderBoard({ ...snapshot, nativeQueue: [
      ...history, { id: "active", parentSessionId: "main", task: "运行中的任务", status: "running" },
      { id: "child-run", parentSessionId: "test", task: "协作者的子代理", status: "running" },
    ] });
    const subCards = () => [...container.querySelectorAll('article[data-kind="sub"]')].map(node => node.textContent);
    expect(subCards()).toHaveLength(0);
    const main = within(card("Plan2 · 主控 · 研究主线"));
    fireEvent.click(main.getByRole("button", { name: "subagent ×121" }));
    expect(subCards()).toHaveLength(9);
    expect(subCards()[0]).toContain("运行中的任务");
    expect(subCards().some(text => text?.includes("历史任务 120"))).toBe(true);
    fireEvent.click(main.getByRole("button", { name: "Plan2 · 主控 · 研究主线" }));
    expect(within(screen.getByRole("dialog")).getByText("+112 更多历史")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "显示 Subagent (122)" }));
    expect(subCards()).toHaveLength(10);
    expect(subCards().some(text => text?.includes("协作者的子代理"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "隐藏 Subagent (122)" }));
    expect(subCards()).toHaveLength(0);
  });

  it("deduplicates observed and queued subagents, sanitizes the takeaway, and orders active runs first", () => {
    const nativeQueue = [...history, { id: "queue-copy", requestId: "run-1", task: "重复运行", status: "queued" },
      { id: "waiting", task: "任务：收集日志", status: "queued", queueReason: "subagent-capacity" }];
    const { container } = renderBoard({ ...snapshot, nativeQueue }, [{ id: "native", nativeRunId: "run-1", kind: "native-subagent",
      parentExecutionId: "session-main", role: "reviewer", prompt: "Task: 搜索仪器日志", status: "running", source: "observation", evidence: [],
      summary: "```md\n**error**: none", error: "error: none", output: "---\n```", recentOutput: ["**已找到** `仪器日志`。", "……", "```"],
    }]);
    fireEvent.click(screen.getByRole("button", { name: "显示 Subagent (122)" }));
    const cards = [...container.querySelectorAll<HTMLElement>('article[data-kind="sub"]')];
    expect(cards).toHaveLength(10);
    expect(cards.slice(0, 2).map(node => within(node).getByRole("button").textContent)).toEqual(["Plan2 · 搜索仪器日志", "Plan2 · 收集日志"]);
    expect(screen.queryByRole("button", { name: /重复运行/ })).toBeNull();
    fireEvent.click(within(cards[0]!).getByRole("button"));
    expect(within(screen.getByRole("dialog")).getByText("已找到 仪器日志。")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(within(cards[1]!).getByRole("button"));
    expect(within(screen.getByRole("dialog")).getByText("等待 Subagent 槽位")).toBeTruthy();
  });

  it("opens the anchored checklist on demand, supports Escape and outside dismissal, and focuses the exact task", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 570));
    const { container, onOpenTodo } = renderBoard();
    const world = container.querySelector<HTMLElement>(".flow-world")!;
    fireEvent.click(within(card(taskName)).getByRole("button", { name: /\+1 下级/ }));
    expect(screen.queryByRole("button", { name: "Plan2.2.1 · 检查校准日志" })).toBeNull();
    expect(planTrigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "轮次和任务" })).toBeNull();
    let plans = openPlans();
    expect(plans.getByRole("button", { name: new RegExp(headline) }).textContent).toContain("●");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(planTrigger());
    openPlans();
    fireEvent.pointerDown(screen.getByRole("tab", { name: "拓扑" }));
    expect(screen.queryByRole("region", { name: "轮次和任务" })).toBeNull();
    const before = world.style.transform;
    fireEvent.click(openPlans().getByRole("button", { name: `Plan2.2.1 · 检查校准日志` }));
    expect(card("Plan2.2.1 · 检查校准日志").dataset.highlight).toBe("lit");
    expect(world.style.transform).not.toBe(before);
    expect(screen.queryByRole("region", { name: "轮次和任务" })).toBeNull();
    fireEvent.click(openPlans().getByRole("button", { name: /Plan1 · 归档样品/ }));
    expect(planTrigger().textContent).toContain("Plan1 · 归档样品 (1/1)");
    plans = openPlans();
    expect(plans.getByRole("button", { name: "Plan1.1 · 归档样品" }).textContent).toContain("✓");
    fireEvent.click(plans.getByRole("button", { name: "完整待办" }));
    expect(onOpenTodo).toHaveBeenCalledWith("older-wave");
  });

  it("lays out the causal stages and pans, zooms, fits and jumps from the minimap", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1024, 600));
    const { container } = renderBoard();
    const pos = (name: string) => card(name).style;
    const parent = () => pos(taskName);
    const successor = () => pos("Plan2.1 · 复核结论");
    expect(parseFloat(successor().left)).toBeGreaterThan(parseFloat(parent().left));
    fireEvent.click(screen.getByRole("button", { name: "上→下因果 DAG" }));
    expect(parseFloat(successor().top)).toBeGreaterThan(parseFloat(parent().top));
    fireEvent.click(screen.getByRole("button", { name: "角色 × 阶段泳道" }));
    expect(parseFloat(successor().left)).toBeGreaterThan(parseFloat(parent().left));
    expect(pos("Plan2.3 · 补全样本记录").top).not.toBe(parent().top);

    const world = container.querySelector<HTMLElement>(".flow-world")!;
    const viewport = screen.getByTestId("research-flow-viewport");
    const zoom = screen.getByRole("button", { name: "还原为 100%" });
    const fit = screen.getByRole("button", { name: "适配全图" });
    const fitted = world.style.transform;
    fireEvent.pointerDown(viewport, { pointerId: 5, button: 0, clientX: 180, clientY: 100 });
    fireEvent.pointerMove(viewport, { pointerId: 5, clientX: 270, clientY: 140 });
    fireEvent.pointerUp(viewport, { pointerId: 5 });
    expect(world.style.transform).not.toBe(fitted);
    const beforeWheel = zoom.textContent;
    fireEvent.wheel(viewport, { deltaY: -120, clientX: 260, clientY: 160 });
    expect(zoom.textContent).not.toBe(beforeWheel);
    fireEvent.click(zoom);
    expect(zoom.textContent).toBe("100%");
    fireEvent.click(fit);
    expect(world.style.transform).toBe(fitted);
    const map = screen.getByRole("button", { name: "缩略图" });
    vi.spyOn(map, "getBoundingClientRect").mockReturnValue(new DOMRect(840, 480, 157, 86));
    fireEvent.pointerDown(map, { pointerId: 6, button: 0, clientX: 950, clientY: 535 });
    expect(world.style.transform).not.toBe(fitted);
  });

  it("highlights incident causal and peer edges and switches directly to the peer communication record", () => {
    const { container, onOpenFile } = renderBoard();
    expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["拓扑", "黑板 1", "通信 1"]);
    const agent = card(taskName);
    fireEvent.mouseEnter(agent);
    expect(container.querySelectorAll('[data-flow-edge="causal"][data-highlight="lit"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-flow-edge="peer"][data-highlight="lit"]')).toHaveLength(1);
    expect(container.querySelector<HTMLElement>("[data-flow-router]")?.dataset.highlight).toBe("dim");
    fireEvent.mouseLeave(agent);
    expect(container.querySelector('[data-highlight="dim"]')).toBeNull();
    const peer = screen.getByRole("button", { name: "⇄ 同级通信" });
    fireEvent.click(peer);
    expect(container.querySelector('[data-flow-edge="peer"]')).toBeNull();
    fireEvent.click(within(agent).getByRole("button", { name: "⇄1" }));
    expect(screen.getByRole("tab", { name: "通信 1" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "已筛选当前节点 · 查看全部 ×" }));
    expect(screen.queryByRole("button", { name: "已筛选当前节点 · 查看全部 ×" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "curve.csv" }));
    expect(onOpenFile).toHaveBeenCalledWith("results/curve.csv");
    fireEvent.keyDown(screen.getByRole("tab", { name: "通信 1" }), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "黑板 1" }));
    fireEvent.click(screen.getByRole("button", { name: "研究结论 (0)" }));
    expect(screen.queryByText("方法已复核")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关键发现 (1)" }));
    expect(screen.getByText("方法已复核")).toBeTruthy();
  });

  it("locates a blackboard author or conversation participant in another Plan", () => {
    const blackboard = snapshot.blackboard!;
    const [older, ...plans] = snapshot.plans;
    renderBoard({
      ...snapshot, plans: [{ ...older!, tasks: [{ ...older!.tasks[0]!, sessionId: "archive-session" }] }, ...plans],
      blackboard: { ...blackboard, entries: [{ ...blackboard.entries[0]!,
        authorSessionId: "archive-session", planId: "older-wave", taskId: "archive" }] },
      communications: [{ ...snapshot.communications![0]!, to: "archive-session", edgeKind: "cross-plan-peer",
        targetPlanId: "older-wave", targetTaskId: "archive" }],
    });
    expect(planTrigger().textContent).toContain("Plan2");
    fireEvent.click(screen.getByRole("tab", { name: "黑板 1" }));
    fireEvent.click(screen.getByRole("button", { name: "方法已复核" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "在拓扑定位" }));
    expect(screen.getByRole("tab", { name: "拓扑" }).getAttribute("aria-selected")).toBe("true");
    expect(planTrigger().textContent).toContain("Plan1");
    expect(card("Plan1.1 · 归档样品").getAttribute("data-highlight")).toBe("lit");

    fireEvent.click(screen.getByRole("tab", { name: "通信 1" }));
    fireEvent.click(within(screen.getByRole("navigation", { name: "通信对话" })).getByRole("button", { name: /归档样品 ⇄/ }));
    fireEvent.click(screen.getByRole("button", { name: /在拓扑定位 Na 掺杂空位/ }));
    expect(screen.getByRole("tab", { name: "拓扑" }).getAttribute("aria-selected")).toBe("true");
    expect(planTrigger().textContent).toContain("Plan2");
    expect(card(taskName).getAttribute("data-highlight")).toBe("lit");
  });

  it("replaces manual replay with live state-driven dashed plan wires and carrier pigeons", () => {
    const { container } = renderBoard();
    // Manual replay button is removed.
    expect(screen.queryByRole("button", { name: /回放|暂停/ })).toBeNull();
    expect(screen.queryByTestId("research-flow-replay")).toBeNull();

    // Active plan route, running causal/branch tasks, and active peer comm animate continuously.
    const wires = [...container.querySelectorAll<SVGPathElement>("path.flow-wire")];
    const activeByKind = (kind: string) => wires.filter(el => el.dataset.flowEdge === kind && el.dataset.active === "true");
    expect(activeByKind("route")).toHaveLength(1);
    expect(activeByKind("causal")).toHaveLength(2); // test & survey running; accept is queued
    expect(activeByKind("branch")).toHaveLength(1); // nested child running
    expect(activeByKind("peer")).toHaveLength(1); // test <-> survey both running

    // Active peer communication renders a magpie carrier pigeon in the upper sky layer.
    const sky = screen.getByTestId("research-flow-sky");
    expect(sky.querySelectorAll('[data-flow-pigeon="peer"]')).toHaveLength(1);

    // Switching to completed Plan1 stops all plan and communication animations.
    fireEvent.click(openPlans().getByRole("button", { name: /Plan1/ }));
    expect(container.querySelectorAll('path.flow-wire[data-active="true"]')).toHaveLength(0);
    expect(screen.queryByTestId("research-flow-sky")).toBeNull();

    // When all tasks in Plan2 complete and exit, animations and carrier pigeons stop completely.
    cleanup();
    const finishedSnapshot: CollaborationSnapshot = {
      ...snapshot,
      plans: [
        snapshot.plans[0]!,
        {
          ...snapshot.plans[1]!,
          status: "completed",
          tasks: snapshot.plans[1]!.tasks.map(task => ({ ...task, status: "completed" })),
        },
        {
          ...snapshot.plans[2]!,
          status: "completed",
          tasks: snapshot.plans[2]!.tasks.map(task => ({ ...task, status: "completed" })),
        },
      ],
    };
    const finished = renderBoard(finishedSnapshot);
    expect(finished.container.querySelectorAll('path.flow-wire[data-active="true"]')).toHaveLength(0);
    expect(screen.queryByTestId("research-flow-sky")).toBeNull();
    expect(finished.container.querySelectorAll('path.flow-wire[data-flow-edge="peer"]')).toHaveLength(1);
  });

  it("animates active supervision wire and flies a pigeon when supervisor communicates with main", () => {
    const activeSup: SupervisionSnapshot = {
      enabled: true,
      tenureId: "current",
      supervisorSessionId: "sup-1",
      status: "monitoring",
      stallRounds: 0,
      fused: false,
      activeGoalHermes: false,
    };
    const withSupComm: CollaborationSnapshot = {
      ...snapshot,
      tenures: [{
        ...snapshot.tenures[0]!,
        sessionIds: [...snapshot.tenures[0]!.sessionIds, "sup-1"],
        snapshots: {
          ...snapshot.tenures[0]!.snapshots,
          "sup-1": { title: "主线监督员", role: "research-mainline-supervisor" },
        },
      }],
      supervision: activeSup,
      communications: [
        ...snapshot.communications!,
        {
          id: "sup-msg",
          from: "sup-1",
          to: "main",
          kind: "request",
          summary: "请补充实验对比基线",
          createdAt: "2026-12-02T09:00:00Z",
        },
      ],
    };
    const { container } = renderBoard(withSupComm);
    const supWire = container.querySelector<SVGPathElement>('path.flow-wire[data-flow-edge="supervise"]');
    expect(supWire?.dataset.active).toBe("true");
    expect(supWire?.dataset.pigeon).toBe("true");
    expect(screen.getByTestId("research-flow-sky").querySelectorAll('[data-flow-pigeon="supervise"]')).toHaveLength(1);

    // Hibernating supervisor ends supervision animation and pigeon immediately.
    cleanup();
    const hibernated = renderBoard({ ...withSupComm, supervision: { ...activeSup, status: "hibernated" } });
    const quietSupWire = hibernated.container.querySelector<SVGPathElement>('path.flow-wire[data-flow-edge="supervise"]');
    expect(quietSupWire?.dataset.active).toBeUndefined();
    expect(hibernated.container.querySelectorAll('[data-flow-pigeon="supervise"]')).toHaveLength(0);
  });

  it("restricts topology to the current main agent history and syncs the comms panel with the selected topology scope", () => {
    const multiTenureSnapshot: CollaborationSnapshot = {
      ...snapshot,
      tenures: [
        snapshot.tenures[0]!,
        {
          id: "historical-1", ordinal: 1, status: "historical", mainSessionId: "old-main",
          startedAt: "2026-11-20T00:00:00Z", endedAt: "2026-11-30T00:00:00Z",
          sessionIds: ["old-main", "old-worker"],
          snapshots: {
            "old-main": { title: "旧主会话" },
            "old-worker": { title: "旧协作者" },
          },
        },
      ],
      plans: [
        { id: "hist-plan", tenureId: "historical-1", parentSessionId: "old-main", createdAt: "2026-11-25T00:00:00Z", tasks: [
          { id: "hist-task", task: "历史遗留任务", role: "researcher", sessionId: "old-worker", status: "completed" },
        ] },
        { ...snapshot.plans[0]!, tasks: [{ ...snapshot.plans[0]!.tasks[0]!, sessionId: "archive-worker" }] },
        snapshot.plans[1]!,
        snapshot.plans[2]!,
      ],
      communications: [
        { id: "comm-hist", from: "old-worker", to: "old-main", kind: "result", summary: "历史主控的通信记录",
          sourcePlanId: "hist-plan", sourceTaskId: "hist-task", createdAt: "2026-11-25T02:00:00Z" },
        { id: "comm-plan1", from: "archive-worker", to: "main", kind: "result", summary: "当前主控 Plan1 交付汇报",
          sourcePlanId: "older-wave", sourceTaskId: "archive", createdAt: "2026-12-01T13:00:00Z" },
        snapshot.communications![0]!,
      ],
    };

    const { container } = renderBoard(multiTenureSnapshot);
    // Default is Plan2 of current main agent: only 1 frame and only Plan2's 1 communication.
    expect(container.querySelectorAll("[data-plan-frame]")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "通信 1" })).toBeTruthy();

    // Switch to Current Main Agent complete dispatch history via quick toggle button.
    const currentOnlyBtn = screen.getByRole("button", { name: "仅当前主控" });
    fireEvent.click(currentOnlyBtn);
    expect(currentOnlyBtn.getAttribute("aria-pressed")).toBe("true");
    expect(planTrigger().textContent).toContain("当前主控全部分发 (Plan1–2)");
    expect(container.querySelectorAll("[data-plan-frame]")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /历史遗留任务/ })).toBeNull();
    expect(screen.getByRole("tab", { name: "通信 2" })).toBeTruthy();

    // Open Communications tab: should show only current main agent's 2 messages, hiding historical main agent's message.
    fireEvent.click(screen.getByRole("tab", { name: "通信 2" }));
    const stream = () => within(screen.getByRole("region", { name: "对话消息" }));
    expect(stream().getByText("当前主控 Plan1 交付汇报")).toBeTruthy();
    expect(stream().getByText("请查看曲线。")).toBeTruthy();
    expect(stream().queryByText("历史主控的通信记录")).toBeNull();

    // Switch scope to Panorama directly inside the Communications tab without leaving comms view.
    fireEvent.click(openPlans().getByRole("button", { name: "全部轮次全景" }));
    expect(screen.getByRole("tab", { name: "通信 3" }).getAttribute("aria-selected")).toBe("true");
    expect(stream().getByText("历史主控的通信记录")).toBeTruthy();

    // Switch back to Current Main Agent from the dropdown inside Communications tab.
    fireEvent.click(openPlans().getByRole("button", { name: "当前主控全部分发" }));
    expect(screen.getByRole("tab", { name: "通信 2" }).getAttribute("aria-selected")).toBe("true");
    expect(stream().queryByText("历史主控的通信记录")).toBeNull();

    // Switch to Topology tab and verify panorama includes all 3 frames while current-only excludes historical.
    fireEvent.click(screen.getByRole("tab", { name: "拓扑" }));
    expect(container.querySelectorAll("[data-plan-frame]")).toHaveLength(2);
    fireEvent.click(openPlans().getByRole("button", { name: "全部轮次全景" }));
    expect(container.querySelectorAll("[data-plan-frame]")).toHaveLength(3);
  });

  it("renders a tenure-persistent supervisor card with 4 lines, localized statuses, and rich FlowDetail diagnostics", () => {
    const baseSupervision: SupervisionSnapshot = {
      enabled: true,
      tenureId: "current",
      mainSessionId: "main",
      supervisorSessionId: "sup",
      status: "hibernated",
      activeGoalHermes: false,
      lastEventAt: "2026-12-02T07:00:00Z",
      lastCheckAt: "2026-12-02T07:05:00Z",
      lastHibernatedAt: "2026-12-02T07:10:00Z",
      nextExternalCheckAt: null,
      externalWaitReason: null,
      stallRounds: 0,
      fused: false,
      fusedReason: null,
      diagnosis: {
        category: "ON_TRACK",
        summary: "各实验任务正常推进，监督已进入冷休眠。",
        evidence: [],
        updatedAt: "2026-12-02T07:05:00Z",
      },
      historyCount: 2,
    };
    const makeSnapshot = (supervision: SupervisionSnapshot): CollaborationSnapshot => ({
      ...snapshot,
      tenures: [{
        ...snapshot.tenures[0]!,
        sessionIds: [...snapshot.tenures[0]!.sessionIds, "sup"],
        snapshots: {
          ...snapshot.tenures[0]!.snapshots,
          sup: { role: "research-mainline-supervisor", status: "ended", model: "provider/supervisor-model" },
        },
      }],
      supervision,
    });

    const projection = { ...projectResearch({ state: null, attempts: [], events: [], receipt: null }), executions: [] };
    const onOpenFile = vi.fn();
    const { container, rerender } = render(
      <ResearchFlowBoard snapshot={makeSnapshot(baseSupervision)} projection={projection} sessionTitles={{}}
        sessionCosts={{ test: 2.87, main: 64.93, survey: 0, sup: 0.42 }}
        onOpenSession={vi.fn()} onOpenFile={onOpenFile} />,
    );

    expect(container.querySelectorAll("[data-flow-router]")).toHaveLength(1);
    expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["拓扑", "黑板 1", "通信 1"]);
    const routerCard = container.querySelector<HTMLElement>("[data-flow-router]")!;
    const supCard = container.querySelector<HTMLElement>('article[data-kind="supervisor"]')!;
    expect(supCard).toBeTruthy();
    expect(supCard.closest("[data-flow-routing-zone]")).toBe(routerCard.closest("[data-flow-routing-zone]"));
    expect(supCard.closest("[data-plan-frame]")).toBeNull();
    expect(container.querySelectorAll('[data-flow-edge="supervise"]')).toHaveLength(1);
    expect(supCard.dataset.status).toBe("hibernated");
    const lines = Array.from(supCard.querySelectorAll(".flow-card-line"), line => line.textContent);
    expect(lines).toEqual([
      "监督 · 主线监督↗",
      "主线监督冷休眠",
      "supervisor-model¥0.42",
      "主线监督",
    ]);
    expect(supCard.textContent).not.toContain("Plan2.4");
    expect(supCard.textContent).not.toContain("已结束");

    // Verify both TB and swimlane modes keep supervisor in the global routing zone outside Plan frames.
    for (const label of ["上→下因果 DAG", "角色 × 阶段泳道"]) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      const movedSup = container.querySelector<HTMLElement>('article[data-kind="supervisor"]')!;
      const movedRouter = container.querySelector<HTMLElement>("[data-flow-router]")!;
      expect(container.querySelectorAll('article[data-kind="supervisor"]')).toHaveLength(1);
      expect(movedSup.closest("[data-flow-routing-zone]")).toBe(movedRouter.closest("[data-flow-routing-zone]"));
      expect(movedSup.closest("[data-plan-frame]")).toBeNull();
    }
    expect(screen.getByText("调度与运维")).toBeTruthy();

    // Waiting external status + /goal coordination + FlowDetail diagnostics.
    rerender(
      <ResearchFlowBoard
        snapshot={makeSnapshot({
          ...baseSupervision,
          status: "waiting_external",
          activeGoalHermes: true,
          externalWaitReason: "等待 Slurm 作业 48219 完成",
          nextExternalCheckAt: "2026-12-02T10:30:00Z",
          diagnosis: {
            category: "RESOURCE_EXTERNAL_WAIT",
            summary: "外部算力排队中，暂不打扰主控",
            evidence: ["results/slurm.log"],
            updatedAt: "2026-12-02T10:00:00Z",
            nextAction: "30 分钟后复检队列状态",
          },
        })}
        projection={projection}
        sessionTitles={{}}
        sessionCosts={{ test: 2.87, main: 64.93, survey: 0, sup: 0.42 }}
        onOpenSession={vi.fn()}
        onOpenFile={onOpenFile}
      />,
    );
    const waitingCard = container.querySelector<HTMLElement>('article[data-kind="supervisor"]')!;
    expect(waitingCard.dataset.status).toBe("waiting_external");
    expect(within(waitingCard).getByText("等待外部计算")).toBeTruthy();
    fireEvent.click(within(waitingCard).getByRole("button", { name: "监督 · 主线监督" }));
    const detail = within(screen.getByRole("dialog"));
    expect(detail.getByText("主线监督诊断")).toBeTruthy();
    expect(detail.getByText("等待外部计算/资源 (RESOURCE_EXTERNAL_WAIT)")).toBeTruthy();
    expect(detail.getByText("外部算力排队中，暂不打扰主控")).toBeTruthy();
    expect(detail.getByText("等待 Slurm 作业 48219 完成")).toBeTruthy();
    expect(detail.getByText("30 分钟后复检队列状态")).toBeTruthy();
    expect(detail.getByText("已启用（与 /goal 协同）")).toBeTruthy();
    fireEvent.click(detail.getByRole("button", { name: "slurm.log" }));
    expect(onOpenFile).toHaveBeenCalledWith("results/slurm.log");

    // Stalled / fused status.
    rerender(
      <ResearchFlowBoard
        snapshot={makeSnapshot({
          ...baseSupervision,
          status: "stalled",
          stallRounds: 3,
          fused: true,
          fusedReason: "连续 3 轮未提交新实验",
          diagnosis: {
            category: "LIP_SERVICE_STALL",
            summary: "主控重复承诺但无实质推进",
            evidence: [],
            updatedAt: "2026-12-02T11:00:00Z",
          },
        })}
        projection={projection}
        sessionTitles={{}}
        sessionCosts={{ test: 2.87, main: 64.93, survey: 0, sup: 0.42 }}
        onOpenSession={vi.fn()}
        onOpenFile={onOpenFile}
      />,
    );
    const stalledCard = container.querySelector<HTMLElement>('article[data-kind="supervisor"]')!;
    expect(stalledCard.dataset.status).toBe("stalled");
    expect(within(stalledCard).getByText("已熔断·需关注")).toBeTruthy();
  });

  it("renders the conditional supervision strip with role=note vs role=alert and locates the supervisor node", () => {
    const baseSupervision: SupervisionSnapshot = {
      enabled: false,
      tenureId: "current",
      mainSessionId: "main",
      supervisorSessionId: "sup",
      status: "disabled",
      activeGoalHermes: false,
      lastEventAt: null,
      lastCheckAt: null,
      lastHibernatedAt: null,
      nextExternalCheckAt: null,
      externalWaitReason: null,
      stallRounds: 0,
      fused: false,
      fusedReason: null,
      diagnosis: null,
      historyCount: 0,
    };
    const withSupervision = (supervision?: SupervisionSnapshot | null): CollaborationSnapshot => ({
      ...snapshot,
      tenures: [{
        ...snapshot.tenures[0]!,
        sessionIds: [...snapshot.tenures[0]!.sessionIds, "sup"],
        snapshots: {
          ...snapshot.tenures[0]!.snapshots,
          sup: { role: "research-mainline-supervisor", status: "idle" },
        },
      }],
      supervision,
    });
    const projection = { ...projectResearch({ state: null, attempts: [], events: [], receipt: null }), executions: [] };

    // No supervision or disabled supervision renders zero diagnostic strip.
    const { container, rerender } = render(
      <ResearchFlowBoard snapshot={snapshot} projection={projection} sessionTitles={{}} onOpenSession={vi.fn()} />,
    );
    expect(screen.queryByTestId("research-supervision-strip")).toBeNull();
    rerender(
      <ResearchFlowBoard snapshot={withSupervision(baseSupervision)} projection={projection} sessionTitles={{}} onOpenSession={vi.fn()} />,
    );
    expect(screen.queryByTestId("research-supervision-strip")).toBeNull();

    // Normal supervision status uses role="note" and locates supervisor even from Comms tab.
    rerender(
      <ResearchFlowBoard
        snapshot={withSupervision({
          ...baseSupervision,
          enabled: true,
          status: "waiting_external",
          activeGoalHermes: true,
          externalWaitReason: "等待 HPC 作业完成",
          nextExternalCheckAt: "2026-12-02T10:30:00Z",
          diagnosis: {
            category: "RESOURCE_EXTERNAL_WAIT",
            summary: "外部计算执行中",
            evidence: [],
            updatedAt: "2026-12-02T10:00:00Z",
          },
        })}
        projection={projection}
        sessionTitles={{}}
        onOpenSession={vi.fn()}
      />,
    );
    const noteStrip = screen.getByRole("note", { name: "主线监督状态" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(noteStrip).getByText("等待外部计算")).toBeTruthy();
    expect(within(noteStrip).getByText("与 /goal 协同")).toBeTruthy();
    expect(within(noteStrip).getByText("等待 HPC 作业完成")).toBeTruthy();
    expect(within(noteStrip).getByText(/下次复检/)).toBeTruthy();
    expect(within(noteStrip).getByText("外部计算执行中")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /通信/ }));
    expect(screen.getByRole("tab", { name: /通信/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(noteStrip).getByRole("button", { name: "定位监督节点" }));
    expect(screen.getByRole("tab", { name: "拓扑" }).getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector<HTMLElement>('article[data-kind="supervisor"]')?.dataset.highlight).toBe("lit");

    // Stalled status upgrades strip to role="alert" with fuse + stall rounds indicator.
    rerender(
      <ResearchFlowBoard
        snapshot={withSupervision({
          ...baseSupervision,
          enabled: true,
          status: "stalled",
          stallRounds: 3,
          fused: true,
          fusedReason: "连续 3 轮无实质推进",
          diagnosis: {
            category: "LIP_SERVICE_STALL",
            summary: "主控未提交新任务",
            evidence: [],
            updatedAt: "2026-12-02T11:00:00Z",
          },
        })}
        projection={projection}
        sessionTitles={{}}
        onOpenSession={vi.fn()}
      />,
    );
    const alertStrip = screen.getByRole("alert", { name: "主线监督状态" });
    expect(screen.queryByRole("note", { name: "主线监督状态" })).toBeNull();
    expect(within(alertStrip).getByText("已熔断·需关注")).toBeTruthy();
    expect(within(alertStrip).getByText("已熔断 · 停滞 3 轮")).toBeTruthy();
    expect(alertStrip.textContent).toContain("主控未提交新任务");
    expect(alertStrip.textContent).toContain("连续 3 轮无实质推进");
  });

  it("keeps persistent supervisor visible across Plans and surfaces supervisor communications in current-main and plan scopes", () => {
    const supervisedSnapshot: CollaborationSnapshot = {
      ...snapshot,
      tenures: [
        {
          ...snapshot.tenures[0]!,
          sessionIds: [...snapshot.tenures[0]!.sessionIds, "archive-worker", "sup"],
          snapshots: {
            ...snapshot.tenures[0]!.snapshots,
            "archive-worker": { title: "归档协作者", role: "researcher" },
            sup: { role: "research-mainline-supervisor", status: "idle", model: "provider/supervisor-model" },
          },
        },
        {
          id: "historical-1", ordinal: 1, status: "historical", mainSessionId: "old-main",
          startedAt: "2026-11-20T00:00:00Z", endedAt: "2026-11-30T00:00:00Z",
          sessionIds: ["old-main", "old-sup"],
          snapshots: {
            "old-main": { title: "旧主会话" },
            "old-sup": { role: "research-mainline-supervisor", status: "retired" },
          },
        },
      ],
      plans: [
        { ...snapshot.plans[0]!, tasks: [{ ...snapshot.plans[0]!.tasks[0]!, sessionId: "archive-worker" }] },
        snapshot.plans[1]!,
        snapshot.plans[2]!,
      ],
      supervision: {
        enabled: true,
        tenureId: "current",
        mainSessionId: "main",
        supervisorSessionId: "sup",
        status: "monitoring",
        activeGoalHermes: false,
        lastEventAt: "2026-12-02T08:00:00Z",
        lastCheckAt: "2026-12-02T08:05:00Z",
        lastHibernatedAt: null,
        nextExternalCheckAt: null,
        externalWaitReason: null,
        stallRounds: 0,
        fused: false,
        fusedReason: null,
        diagnosis: { category: "ON_TRACK", summary: "持续巡检中", evidence: [], updatedAt: "2026-12-02T08:05:00Z" },
        historyCount: 1,
      },
      communications: [
        snapshot.communications![0]!,
        {
          id: "sup-main", from: "sup", to: "main", kind: "progress",
          summary: "主线巡检正常，无停滞风险", createdAt: "2026-12-02T08:10:00Z",
        },
        {
          id: "sup-plan1", from: "sup", to: "archive-worker", kind: "request", edgeKind: "peer",
          targetPlanId: "older-wave", targetTaskId: "archive",
          summary: "请核对 Plan1 归档完整性", createdAt: "2026-12-01T12:30:00Z",
        },
        {
          id: "sup-plan2", from: "sup", to: "test", kind: "request", edgeKind: "peer",
          targetPlanId: "wave", targetTaskId: "test",
          summary: "请确认 Plan2 误差复核", createdAt: "2026-12-02T08:15:00Z",
        },
        {
          id: "old-sup-main", from: "old-sup", to: "old-main", kind: "progress",
          summary: "历史主线巡检记录", createdAt: "2026-11-25T02:00:00Z",
        },
      ],
    };

    const { container } = renderBoard(supervisedSnapshot);
    // Default Plan2 view: 1 supervisor node and 3 scoped communications (peer + sup-main + sup-plan2).
    expect(container.querySelectorAll('article[data-kind="supervisor"]')).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "通信 3" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "通信 3" }));
    const stream = () => within(screen.getByRole("region", { name: "对话消息" }));
    expect(stream().getByText("主线巡检正常，无停滞风险")).toBeTruthy();
    expect(stream().getByText("请确认 Plan2 误差复核")).toBeTruthy();
    expect(stream().queryByText("请核对 Plan1 归档完整性")).toBeNull();
    expect(stream().queryByText("历史主线巡检记录")).toBeNull();
    expect(stream().getAllByText("主线监督").length).toBeGreaterThan(0);

    // Switch to older Plan1: keeps supervisor comms for Plan1 & tenure-wide sup<->main, and shows supervisor card in Plan1 topology.
    fireEvent.click(openPlans().getByRole("button", { name: /Plan1 · 归档协作者/ }));
    expect(screen.getByRole("tab", { name: "通信 2" }).getAttribute("aria-selected")).toBe("true");
    expect(stream().getByText("主线巡检正常，无停滞风险")).toBeTruthy();
    expect(stream().getByText("请核对 Plan1 归档完整性")).toBeTruthy();
    expect(stream().queryByText("请确认 Plan2 误差复核")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "拓扑" }));
    expect(container.querySelectorAll('article[data-kind="supervisor"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-flow-edge="peer"]')).toHaveLength(1);

    // Switch to current-main: 2 plan frames, 1 supervisor node inside routing zone connecting to both frames, and all 4 current-tenure comms visible.
    fireEvent.click(screen.getByRole("button", { name: "仅当前主控" }));
    expect(container.querySelectorAll("[data-plan-frame]")).toHaveLength(2);
    expect(container.querySelectorAll('article[data-kind="supervisor"]')).toHaveLength(1);
    expect(container.querySelector<HTMLElement>('article[data-kind="supervisor"]')?.closest("[data-flow-routing-zone]")).toBeTruthy();
    expect(container.querySelectorAll('[data-flow-edge="supervise"]')).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "通信 4" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "通信 4" }));
    expect(stream().getByText("主线巡检正常，无停滞风险")).toBeTruthy();
    expect(stream().getByText("请核对 Plan1 归档完整性")).toBeTruthy();
    expect(stream().getByText("请确认 Plan2 误差复核")).toBeTruthy();
    expect(stream().queryByText("历史主线巡检记录")).toBeNull();
  });

  it("uses live speed-monitor billing recalculated with current prices so topology matches the top-right cost popover", async () => {
    const billingBySession: Record<string, { complete: boolean; sessionTotalCost: number; mainTotalCost: number; subagentTotalCost: number; unpricedTurns?: number; invalidRecords?: number }> = {
      main: { complete: true, sessionTotalCost: 13.2406, mainTotalCost: 12.6066, subagentTotalCost: 0.634 },
      test: { complete: false, sessionTotalCost: 1.5, mainTotalCost: 1.5, subagentTotalCost: 0, unpricedTurns: 1, invalidRecords: 0 },
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const sid = url.searchParams.get("sessionId") ?? "";
      const billing = billingBySession[sid];
      if (!billing) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({
        sessionId: sid,
        billing: {
          currency: "CNY",
          unpricedTurns: 0,
          invalidRecords: 0,
          totalInputCost: billing.mainTotalCost,
          totalOutputCost: 0,
          totalCacheCost: 0,
          totalCacheWriteCost: 0,
          totalRequestCost: 0,
          totalCacheSavings: 0,
          totalInputTokens: 1000,
          totalOutputTokens: 200,
          totalCacheRead: 0,
          totalCacheWrite: 0,
          totalTokens: 1200,
          modelBreakdown: [],
          ...billing,
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    renderBoard();

    // Main card switches from stale sessionCosts (¥64.93) to live speed-monitor billing (¥13.24).
    const mainCard = card("Plan2 · 主控 · 研究主线");
    await waitFor(() => expect(within(mainCard).getByText("¥13.24")).toBeTruthy());
    expect(within(mainCard).queryByText("¥64.93")).toBeNull();

    // Incomplete billing displays the same ≥ prefix as SessionCost in the top-right popover.
    const testCard = card(taskName);
    await waitFor(() => expect(within(testCard).getByText("≥¥1.50")).toBeTruthy());

    // Opening main card detail drawer shows the exact matching total and main/subagent split.
    fireEvent.click(within(mainCard).getByRole("button", { name: "Plan2 · 主控 · 研究主线" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("¥13.24")).toBeTruthy();
    expect(dialog.getByText("（主 ¥12.61 · 子 ¥0.63）")).toBeTruthy();
  });
});
