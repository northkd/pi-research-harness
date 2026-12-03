import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResearchBlackboardSnapshot } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { ResearchAgentCanvas, type CanvasSessionCluster } from "../ResearchAgentCanvas.js";
import type { CollaborationCommunicationItem, CollaborationPlan, CollaborationPlanTask } from "../use-research-collaboration.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 4, minute)).toISOString();
const task = (id: string, title: string, extra: Partial<CollaborationPlanTask> = {}): CollaborationPlanTask =>
  ({ id, role: "numerics", task: title, status: "completed", modelTier: "worker", ...extra });
const plan = (id: string, minute: number, tasks: CollaborationPlanTask[], extra: Partial<CollaborationPlan> = {}): CollaborationPlan =>
  ({ id, parentSessionId: "main", createdAt: at(minute), tasks, ...extra });

function cluster(id: string, title: string, isCaptain = false): CanvasSessionCluster {
  return {
    sessionExec: { id, sessionId: id, kind: "pi-session", status: "idle", source: "observation", evidence: [] },
    title, roleObj: { name: "numerics", skills: [] }, isCaptain, childSubs: [], childRoleGroups: [],
  };
}

const lead = cluster("main", "03-通信连接hpc", true);
const worker = cluster("worker", "端点可比性盘点");
const plans = [
  plan("new", 10, [
    task("audit", "Na 批次｜端点可比性盘点\n核对已有端点。", { sessionId: "worker", startedAt: at(12), finishedAt: at(18) }),
    task("theory", "Na 批次｜下一判据与停止条件", { role: "theory", startedAt: at(14), finishedAt: at(19) }),
    task("verify", "Na 批次｜非 VASP 交付总验收", { role: "reviewer", dependsOn: ["audit", "theory"], status: "queued", createdAt: at(20) }),
  ], { revision: 4 }),
  plan("old", 0, [task("lit", "显式占位调研", { role: "literature" })]),
  plan("nested", 11, [task("child", "核对 Ba 分支")], { parentSessionId: "worker" }),
];
const blackboard: ResearchBlackboardSnapshot = {
  entries: [{
    id: "entry", category: "conclusion", title: "两池确证可比 0 对", summary: "沿用 D1 停止条件。",
    evidence: ["evidence/endpoint-join.md", "../private.md"], tags: [], authorSessionId: "worker", authorRole: "numerics",
    planId: "new", taskId: "audit", source: "report", createdAt: at(18), updatedAt: at(19),
  }],
  counts: { total: 1, conclusion: 1, finding: 0, deadEnd: 0, artifact: 0, openQuestion: 0 },
  updatedAt: at(19),
};
const communication = (id: string, source: string, target: string, summary: string): CollaborationCommunicationItem => ({
  id, from: "worker", to: target, kind: "decision", edgeKind: "peer", sourcePlanId: "new", sourceTaskId: source,
  targetPlanId: "new", targetTaskId: target, summary, createdAt: at(19),
});
const decision = {
  decisionId: "route-1", decidedAt: at(10), routerModelObserved: "oc/deepseek-v4.1-flash",
  providerChannel: "oc", route: "research_dispatch", topology: "independent_fanout",
  reason: "并行核对两个端点", fallbackUsed: false, latencyMs: 85,
} as const;
const base = {
  clusters: [lead, worker], plans, stale: false, onAgent: vi.fn(), statusLabel: (s: string) => s, roleLabel: (s: string) => s,
};
const viewport = () => within(screen.getByTestId("research-canvas-viewport"));
const inspector = () => within(screen.getByTestId("research-topology-inspector"));
const switchView = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("precision research topology", () => {
  it("starts in the newest wave, groups nested plans, and selects older waves from the rail", () => {
    render(<ResearchAgentCanvas {...base} />);
    expect(screen.getByRole("tab", { name: "波次拓扑" }).getAttribute("aria-selected")).toBe("true");
    const rail = within(screen.getByRole("navigation", { name: "研究波次" }));
    const waves = rail.getAllByTestId("canvas-wave-item");
    expect(waves).toHaveLength(2);
    expect(waves[0]?.textContent).toContain("W2");
    expect(waves[0]?.textContent).toContain("4 智能体");
    expect(viewport().getByText("步骤 1 · 2 项")).toBeTruthy();
    expect(viewport().getByText("汇合验收 · 1")).toBeTruthy();
    expect(viewport().queryByText("核对 Ba 分支")).toBeNull();
    fireEvent.click(waves[1]!);
    expect(waves[1]?.getAttribute("aria-pressed")).toBe("true");
    expect(viewport().getByText("显式占位调研")).toBeTruthy();
    expect(viewport().queryByText("下一判据与停止条件")).toBeNull();
  });

  it("selects a macro wave with one click and drills down on double-click", () => {
    render(<ResearchAgentCanvas {...base} blackboard={blackboard} />);
    switchView("全景支线");
    expect(viewport().getAllByTestId("canvas-plan-node")).toHaveLength(2);
    const wave = viewport().getByRole("button", { name: /W2/ });
    fireEvent.click(wave);
    expect(inspector().getByText("两池确证可比 0 对")).toBeTruthy();
    expect(inspector().getByRole("button", { name: /端点可比性盘点/ })).toBeTruthy();
    expect(viewport().queryByTestId("canvas-queued-task-node")).toBeNull();
    fireEvent.doubleClick(wave);
    expect(screen.getByRole("tab", { name: "波次拓扑" }).getAttribute("aria-selected")).toBe("true");
    expect(viewport().getByText("下一判据与停止条件")).toBeTruthy();
  });

  it("uses real spans and jumps from a waterfall row to its node and inspector", () => {
    render(<ResearchAgentCanvas {...base} />);
    switchView("执行瀑布流");
    const table = screen.getByRole("table", { name: "执行瀑布流" });
    expect(within(table).getByRole("columnheader", { name: "执行时间轴" })).toBeTruthy();
    const audit = within(table).getByRole("button", { name: "端点可比性盘点" });
    const theory = within(table).getByRole("button", { name: "下一判据与停止条件" });
    const bar = (button: HTMLElement) => button.closest("tr")!.querySelector<HTMLElement>(".research-trace-bar")!;
    expect(parseFloat(bar(audit).style.left)).toBeLessThan(parseFloat(bar(theory).style.left));
    expect(parseFloat(bar(audit).style.width)).toBeGreaterThan(parseFloat(bar(theory).style.width));
    fireEvent.click(theory);
    expect(viewport().getByRole("button", { name: "下一判据与停止条件" }).getAttribute("aria-pressed")).toBe("true");
    expect(inspector().getByText("Na 批次｜下一判据与停止条件")).toBeTruthy();
  });

  it("opens original task details, evidence and nested plans without bypassing the inspector", () => {
    const onOpenEvidence = vi.fn();
    const onOpenSession = vi.fn();
    const onSelectSession = vi.fn();
    render(<ResearchAgentCanvas {...base} blackboard={blackboard} onOpenEvidence={onOpenEvidence} onOpenSession={onOpenSession} onSelectSession={onSelectSession} />);
    fireEvent.click(viewport().getByRole("button", { name: "端点可比性盘点" }));
    expect(inspector().getByRole("heading", { name: "Na 批次｜端点可比性盘点" })).toBeTruthy();
    expect(inspector().getByText(/核对已有端点/)).toBeTruthy();
    expect(inspector().getByText("沿用 D1 停止条件。")).toBeTruthy();
    expect(inspector().queryByText("private.md")).toBeNull();
    fireEvent.click(inspector().getByRole("button", { name: "endpoint-join.md" }));
    fireEvent.click(inspector().getByRole("button", { name: "打开会话" }));
    expect(onOpenEvidence).toHaveBeenCalledWith("evidence/endpoint-join.md");
    expect(onSelectSession).toHaveBeenCalledWith("worker");
    expect(onOpenSession).toHaveBeenCalledWith("worker");
    fireEvent.click(inspector().getByRole("button", { name: /核对 Ba 分支/ }));
    expect(inspector().getByRole("heading", { name: "核对 Ba 分支" })).toBeTruthy();
    expect(inspector().getByRole("button", { name: /核对 Ba 分支/ })).toBeTruthy();
  });

  it("renders a focused peer chord and restores all threads on request", () => {
    const communications = [
      communication("pair-a", "audit", "theory", "已同步限定条件"),
      communication("pair-b", "theory", "audit", "复核后达成一致"),
      communication("other", "audit", "verify", "另外一组归档"),
    ];
    render(<ResearchAgentCanvas {...base} communications={communications} />);
    fireEvent.click(viewport().getByRole("button", { name: /同伴互聊 2 条/ }));
    expect(inspector().getByRole("tab", { name: /同行通信/ }).getAttribute("aria-selected")).toBe("true");
    expect(inspector().getByText("已同步限定条件")).toBeTruthy();
    expect(inspector().getByText("复核后达成一致")).toBeTruthy();
    expect(inspector().queryByText("另外一组归档")).toBeNull();
    fireEvent.click(inspector().getByRole("button", { name: "查看全部对话" }));
    expect(inspector().getByText("另外一组归档")).toBeTruthy();
  });

  it("keeps the router quiet at rest and replays new or selected decisions", () => {
    const props = { ...base, plans: [{ ...plans[0]!, routerDecision: decision }, ...plans.slice(1)] };
    const { container, rerender } = render(<ResearchAgentCanvas {...props} />);
    const sky = () => screen.getByTestId("research-dispatch-sky");
    expect(container.querySelectorAll(".rt-observation-tether")).toHaveLength(1);
    expect(container.querySelector(".rt-dispatch-arc, .rt-passive-arc, .pkt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "旁观路由 · OC" }));
    expect(inspector().getByText("OC → Sqface → 官方")).toBeTruthy();
    expect(inspector().getByText("并行核对两个端点")).toBeTruthy();
    expect(container.querySelector(".rt-flier")).toBeTruthy();
    const firstReplay = sky().getAttribute("data-wave");
    fireEvent.click(screen.getByRole("button", { name: "回放分发" }));
    expect(sky().getAttribute("data-wave")).not.toBe(firstReplay);
    const secondReplay = sky().getAttribute("data-wave");
    rerender(<ResearchAgentCanvas {...props} plans={[{ ...props.plans[0]!, routerDecision: { ...decision, decisionId: "route-2" } }, ...plans.slice(1)]} />);
    expect(sky().getAttribute("data-wave")).not.toBe(secondReplay);
  });

  it("keeps replay and node selection usable with reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const { container } = render(<ResearchAgentCanvas {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "回放分发" }));
    expect(screen.getByTestId("research-dispatch-sky").hasAttribute("data-wave")).toBe(true);
    expect(container.querySelector(".rt-dispatch-arc, .pkt")).toBeNull();
  });

  it("synthesizes a wave for standalone collaborators and opens the original execution", () => {
    const onAgent = vi.fn();
    const linked = { ...worker, sessionExec: { ...worker.sessionExec, parentExecutionId: "main" } };
    render(<ResearchAgentCanvas {...base} clusters={[lead, linked]} plans={[]} onAgent={onAgent} />);
    expect(screen.getAllByTestId("canvas-wave-item")).toHaveLength(1);
    fireEvent.click(viewport().getByRole("button", { name: "端点可比性盘点" }));
    fireEvent.click(inspector().getByRole("button", { name: "打开会话" }));
    expect(onAgent).toHaveBeenCalledWith(linked.roleObj, linked.sessionExec);
  });

  it("uses real queue callbacks and filters finished tasks while retaining queued work", () => {
    const onOpenQueue = vi.fn();
    const onJumpPlanTask = vi.fn();
    render(<ResearchAgentCanvas {...base} onOpenQueue={onOpenQueue} onJumpPlanTask={onJumpPlanTask} />);
    fireEvent.click(screen.getByRole("button", { name: "隐藏已结束" }));
    expect(viewport().queryByText("下一判据与停止条件")).toBeNull();
    fireEvent.click(viewport().getByRole("button", { name: "非 VASP 交付总验收" }));
    fireEvent.click(inspector().getByRole("button", { name: "排队管理" }));
    fireEvent.click(inspector().getByRole("button", { name: "提前启动" }));
    expect(onOpenQueue).toHaveBeenCalledWith("new");
    expect(onJumpPlanTask).toHaveBeenCalledWith("new", "verify", 4);
  });

  it("reveals an externally selected nested plan in its parent wave", () => {
    const { rerender } = render(<ResearchAgentCanvas {...base} />);
    switchView("全景支线");
    rerender(<ResearchAgentCanvas {...base} highlightedPlanId="nested" />);
    expect(screen.getByRole("tab", { name: "波次拓扑" }).getAttribute("aria-selected")).toBe("true");
    expect(inspector().getByRole("heading", { name: "核对 Ba 分支" })).toBeTruthy();
  });
});
