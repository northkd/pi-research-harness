import type { ResearchBlackboardEntry } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchBlackboardView } from "../ResearchBlackboardView.js";

const [authorSessionId, planId, taskId] = ["numeric-session", "interface-plan", "interface-resistance"];
const createdAt = "2026-12-01T08:00:00Z";
const updatedAt = "2026-12-02T06:15:00Z";
const summary = "两个温区内界面电阻都下降了。\n\n控制组复核了同一批样品。";
const baseline = { authorSessionId, authorRole: "numerics", planId, taskId, createdAt, updatedAt, source: "explicit" as const };
const entries: ResearchBlackboardEntry[] = [
  { ...baseline, id: "finding", category: "finding", title: "对照样品复现", summary: "已复现。",
    evidence: [], tags: ["复现"] },
  { ...baseline, id: "conclusion", category: "conclusion", title: "界面电阻已下降", summary,
    evidence: ["results/interface.csv", "results/interface.csv", "results/conditions.md", "../private.md"],
    tags: ["已验证", "电阻", "温区", "冻结"] },
  { ...baseline, id: "question", category: "open-question", title: "排查温控偏差", summary: "仍需温控曲线。",
    evidence: [], tags: ["待复核"] },
  { ...baseline, id: "artifact", category: "artifact", title: "归档原始记录", summary: "扫描数据。",
    evidence: ["records/SCAN.H5"], tags: [] },
  { ...baseline, id: "dead-end", category: "dead-end", title: "排除样品受潮", summary: "湿度没有变化。",
    evidence: [], tags: [] },
  { ...baseline, id: "report", category: "conclusion", title: "绝对误差在阈值内", summary: "两次标定一致。",
    authorSessionId: "", authorRole: "validation", source: "report", evidence: [], tags: [] },
];
const agentLabels = {
  sessionTitles: { [authorSessionId]: "界面拟合专员" },
  planTaskLabels: { [`${planId}:${taskId}`]: "复核界面电阻" },
};
const planCodes = new Map([[planId, "Plan4"]]);
const taskCodes = new Map([[JSON.stringify([planId, taskId]), "Plan4.1"]]);

afterEach(cleanup);

describe("ResearchBlackboardView", () => {
  it("shows live counts for all five categories and puts conclusions before other groups", () => {
    render(<ResearchBlackboardView entries={entries} />);
    const filters = within(screen.getByRole("group", { name: "黑板分类" }));
    const groups = ["全部 (6)", "研究结论 (2)", "关键发现 (1)", "待解决问题 (1)", "研究产物 (1)", "已排除方向 (1)"];
    expect(filters.getAllByRole("button").map(button => button.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "false", "false", "false"]);
    groups.forEach(name => expect(filters.getByRole("button", { name })).toBeTruthy());
    expect(screen.getAllByRole("heading", { level: 2 })[0]?.textContent).toBe("核心研究结论 (2)");

    for (const [index, title] of ["界面电阻已下降", "对照样品复现", "排查温控偏差", "归档原始记录", "排除样品受潮"].entries()) {
      fireEvent.click(filters.getByRole("button", { name: groups[index + 1] }));
      expect(screen.getByRole("button", { name: title })).toBeTruthy();
      expect(Boolean(screen.queryByRole("heading", { name: "核心研究结论 (2)" }))).toBe(index === 0);
      expect(screen.getAllByRole("article")).toHaveLength(index === 0 ? 2 : 1);
    }
  });

  it("searches summary, author, tag and evidence and switches to a compact table", () => {
    render(<ResearchBlackboardView entries={entries} agentLabels={agentLabels} />);
    const search = screen.getByRole("searchbox", { name: "搜索黑板" });
    fireEvent.change(search, { target: { value: "界面拟合专员" } });
    expect(screen.getByRole("button", { name: "全部 (5)" })).toBeTruthy();
    for (const query of ["同一批样品", "冻结", "INTERFACE.CSV"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole("button", { name: "全部 (1)" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "界面电阻已下降" })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: "紧凑表格" }));
    const table = within(screen.getByRole("table", { name: "黑板条目" }));
    expect(table.getAllByRole("columnheader").map(cell => cell.textContent)).toEqual(["分类", "标题", "作者", "证据", "更新时间"]);
    expect(table.getAllByRole("row")).toHaveLength(2);
    expect(table.getByText("2")).toBeTruthy();
    fireEvent.click(table.getByRole("button", { name: "界面电阻已下降" }));
    expect(screen.getByRole("dialog", { name: "界面电阻已下降" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "分组看板" }));
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.change(search, { target: { value: "其他线索" } });
    expect(screen.getByText("没有符合条件的黑板条目。")).toBeTruthy();
  });

  it("opens the full reader with provenance and routes evidence, author and topology actions", () => {
    const onOpenFile = vi.fn();
    const onOpenSession = vi.fn();
    const onLocateSession = vi.fn();
    render(<ResearchBlackboardView {...{ entries, agentLabels, planCodes, taskCodes, onOpenFile, onOpenSession, onLocateSession }} />);
    const card = screen.getByRole("button", { name: "界面电阻已下降" }).closest("article")!;
    expect(within(card).queryByText("冻结")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "数值计算 · Plan4.1 ↗" }));
    expect(onOpenSession).toHaveBeenLastCalledWith(authorSessionId);
    expect(screen.queryByRole("dialog")).toBeNull();
    const trigger = within(card).getByRole("button", { name: "界面电阻已下降" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog", { name: "界面电阻已下降" }));
    expect(dialog.getByText(/两个温区内界面电阻都下降了/).textContent).toBe(summary);
    expect(dialog.getByText("冻结")).toBeTruthy();
    expect(dialog.getByText("显式记录")).toBeTruthy();
    expect(dialog.getByText("Plan4")).toBeTruthy();
    expect(dialog.getByText("Plan4.1 · 复核界面电阻")).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "private.md" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "interface.csv" }));
    expect(onOpenFile).toHaveBeenCalledWith("results/interface.csv");
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "进入作者会话 ↗" }));
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    expect(onOpenSession).toHaveBeenLastCalledWith(authorSessionId);
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "在拓扑定位" }));
    expect(onLocateSession).toHaveBeenCalledWith(authorSessionId, planId, taskId);
  });

  it("dismisses the reader when the workspace hides or the backdrop is clicked", () => {
    const props = { entries, onOpenSession: vi.fn(), onLocateSession: vi.fn() };
    const { rerender } = render(<ResearchBlackboardView {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "绝对误差在阈值内" }));
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: /进入作者会话|在拓扑定位/ })).toBeNull();
    fireEvent.click(screen.getByTestId("research-blackboard-backdrop"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "绝对误差在阈值内" }));
    rerender(<ResearchBlackboardView {...props} visible={false} />);
    rerender(<ResearchBlackboardView {...props} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders disputed and superseded lifecycle badges, toggles hidden superseded items, and jumps via reader links", () => {
    const lifecycleEntries: ResearchBlackboardEntry[] = [
      {
        ...baseline, id: "old-claim", category: "conclusion", title: "旧势垒结论 0.42 eV",
        summary: "初版粗网格结果。", evidence: ["results/v1.csv"], tags: [],
        status: "superseded", disputedBy: ["challenge-claim"], supersededBy: "new-claim",
        updatedAt: "2026-12-02T09:00:00Z",
      },
      {
        ...baseline, id: "challenge-claim", category: "open-question", title: "质疑粗网格收敛性",
        summary: "1x1x1 k 网格未收敛。", evidence: ["results/kmesh.log"], tags: [],
        disputes: "old-claim",
        updatedAt: "2026-12-02T09:10:00Z",
      },
      {
        ...baseline, id: "new-claim", category: "conclusion", title: "收敛势垒结论 0.29 eV",
        summary: "4x4x4 k 网格复算收敛。", evidence: ["results/v2.csv"], tags: [],
        supersedes: "old-claim",
        updatedAt: "2026-12-02T09:20:00Z",
      },
      {
        ...baseline, id: "disputed-claim", category: "finding", title: "界面扩散温度拐点",
        summary: "尚待复核。", evidence: [], tags: [],
        status: "disputed", disputedBy: ["challenge-claim"],
        updatedAt: "2026-12-02T08:30:00Z",
      },
    ];
    render(<ResearchBlackboardView entries={lifecycleEntries} />);

    // Superseded card is dimmed and marked; disputed card is marked.
    const oldCard = screen.getByRole("button", { name: "旧势垒结论 0.42 eV" }).closest("article")!;
    expect(oldCard.getAttribute("data-lifecycle")).toBe("superseded");
    expect(within(oldCard).getByText("已被取代")).toBeTruthy();

    const disputedCard = screen.getByRole("button", { name: "界面扩散温度拐点" }).closest("article")!;
    expect(disputedCard.getAttribute("data-lifecycle")).toBe("disputed");
    expect(within(disputedCard).getByText("存疑")).toBeTruthy();

    // Toggle hides superseded entries and updates counts.
    const toggle = screen.getByRole("button", { name: "隐藏已被取代 (1)" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "旧势垒结论 0.42 eV" })).toBeNull();
    expect(screen.getByRole("button", { name: "全部 (3)" })).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "旧势垒结论 0.42 eV" })).toBeTruthy();

    // Reader exposes clickable lifecycle links between superseded, disputing, and superseding entries.
    fireEvent.click(screen.getByRole("button", { name: "旧势垒结论 0.42 eV" }));
    const oldDialog = within(screen.getByRole("dialog", { name: "旧势垒结论 0.42 eV" }));
    expect(oldDialog.getByText("old-claim")).toBeTruthy();
    fireEvent.click(oldDialog.getByRole("button", { name: /查看取代结论：收敛势垒结论 0\.29 eV/ }));
    const newDialog = within(screen.getByRole("dialog", { name: "收敛势垒结论 0.29 eV" }));
    expect(newDialog.getByText("new-claim")).toBeTruthy();
    fireEvent.click(newDialog.getByRole("button", { name: /查看原条目：旧势垒结论 0\.42 eV/ }));
    expect(screen.getByRole("dialog", { name: "旧势垒结论 0.42 eV" })).toBeTruthy();
  });
});
