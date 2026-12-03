import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchCommExplorer } from "../ResearchCommExplorer.js";
import { buildDisplayCommunications } from "../ResearchCommunicationFeed.js";
import type { CollaborationCommunicationItem } from "../use-research-collaboration.js";

const sessionTitles = { alpha: "已有端点盘点", beta: "下一判据", gamma: "误差复核", delta: "样品汇总" };
const items: CollaborationCommunicationItem[] = [
  { id: "reply", from: "beta", to: "alpha", kind: "reply", edgeKind: "peer",
    summary: "回复校准请求", createdAt: "2026-12-02T09:30:00Z" },
  { id: "cross", from: "alpha", to: "gamma", kind: "decision", edgeKind: "cross-plan-peer",
    summary: "采用新版误差判据", createdAt: "2026-12-02T11:00:00Z" },
  { id: "pending", from: "alpha", to: "beta", kind: "request", edgeKind: "peer", intent: "verify",
    summary: `请复核校准记录\n\n${"先确认对照组的采样窗口和仪器配置。".repeat(12)}`,
    evidence: ["results/capture.csv", "../private.csv"], createdAt: "2026-12-02T08:00:00Z" },
  { id: "settled", from: "alpha", to: "beta", kind: "request", edgeKind: "peer", peerSettled: true,
    summary: "同步已确认的采样窗口", createdAt: "2026-12-02T09:45:00Z" },
  { id: "resolved", from: "delta", to: "beta", kind: "request", edgeKind: "parent-child", crossPlan: true, resolved: true,
    summary: "共享样品清单", createdAt: "2026-12-02T10:30:00Z" },
  { id: "progress", from: "alpha", to: "delta", kind: "progress",
    summary: "整理实验记录", createdAt: "2026-12-02T07:00:00Z" },
];
const rows = buildDisplayCommunications(items, { sessionTitles });

const messageStream = () => within(screen.getByRole("region", { name: "对话消息" }));
const messageDates = () => messageStream().getAllByRole("article").map(message => message.querySelector("time")?.dateTime);
const pairButton = () => within(screen.getByRole("navigation", { name: "通信对话" }))
  .getByRole("button", { name: /已有端点盘点 ⇄ 下一判据/ });

afterEach(cleanup);

describe("ResearchCommExplorer", () => {
  it("groups unordered pairs and switches between a newest-first timeline and a chronological dialogue", () => {
    render(<ResearchCommExplorer rows={rows} />);
    const rail = within(screen.getByRole("navigation", { name: "通信对话" }));
    expect(rail.getAllByRole("button").map(button => button.textContent)).toEqual([
      expect.stringContaining("全部时间流 (6)"),
      expect.stringContaining("已有端点盘点 ⇄ 误差复核"),
      expect.stringContaining("下一判据 ⇄ 样品汇总"),
      expect.stringContaining("已有端点盘点 ⇄ 下一判据"),
      expect.stringContaining("已有端点盘点 ⇄ 样品汇总"),
    ]);
    expect(messageDates()).toEqual(items.map(item => item.createdAt).sort().reverse());

    fireEvent.click(pairButton());
    expect(pairButton().getAttribute("aria-current")).toBe("true");
    expect(within(pairButton()).getByText("3")).toBeTruthy();
    expect(messageDates()).toEqual([items[2]!.createdAt, items[0]!.createdAt, items[3]!.createdAt]);
    const messages = messageStream().getAllByRole("article");
    expect(messages.map(message => message.dataset.direction)).toEqual(["a", "b", "a"]);
    expect(messages[0]?.textContent).toContain("已有端点盘点 → 下一判据");
    expect(messages[1]?.textContent).toContain("下一判据 → 已有端点盘点");

    fireEvent.click(rail.getByRole("button", { name: "全部时间流 (6)" }));
    expect(messageDates()).toEqual(items.map(item => item.createdAt).sort().reverse());
  });

  it("filters cross-Plan, same-level and unanswered requests using the display flags", () => {
    render(<ResearchCommExplorer rows={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "待回复 (1)" }));
    expect(messageStream().getAllByRole("article")).toHaveLength(1);
    expect(messageStream().getByText("请复核校准记录")).toBeTruthy();
    expect(messageStream().getByText("待回复")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "跨 Plan (2)" }));
    expect(messageStream().getAllByRole("article")).toHaveLength(2);
    expect(messageStream().getByText("采用新版误差判据")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "同级协作 (3)" }));
    expect(messageStream().getAllByRole("article")).toHaveLength(3);
    expect(messageStream().queryByText("采用新版误差判据")).toBeNull();
  });

  it("searches agent names, briefs, summaries, tags and evidence filenames with live counts", () => {
    render(<ResearchCommExplorer rows={rows} />);
    const search = screen.getByRole("searchbox", { name: "搜索通信" });
    for (const [query, count] of [["误差复核", 1], ["校准请求", 1], ["仪器配置", 1], ["已回复", 2], ["CAPTURE.CSV", 1]] as const) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole("button", { name: `全部 (${count})` })).toBeTruthy();
      expect(messageStream().getAllByRole("article")).toHaveLength(count);
    }
    fireEvent.change(search, { target: { value: "无匹配关键词" } });
    expect(messageStream().getByText("没有符合条件的通信。")).toBeTruthy();
  });

  it("opens evidence and sessions, locates either participant and clears topology filters", () => {
    const onOpenFile = vi.fn();
    const onOpenSession = vi.fn();
    const onLocateNode = vi.fn();
    const clearFilter = vi.fn();
    render(<ResearchCommExplorer rows={rows} {...{ onOpenFile, onOpenSession, onLocateNode, clearFilter }} />);
    fireEvent.click(pairButton());
    fireEvent.click(screen.getByRole("button", { name: "已有端点盘点 ↗" }));
    expect(onOpenSession).toHaveBeenCalledWith("alpha");
    fireEvent.click(screen.getByRole("button", { name: "在拓扑定位 下一判据" }));
    expect(onLocateNode).toHaveBeenCalledWith("beta");
    fireEvent.click(screen.getByRole("button", { name: "capture.csv" }));
    expect(onOpenFile).toHaveBeenCalledWith("results/capture.csv");
    expect(screen.queryByRole("button", { name: "private.csv" })).toBeNull();
    const disclosure = messageStream().getByText("展开全文").closest("details");
    expect(disclosure?.open).toBe(false);
    fireEvent.click(messageStream().getByText("展开全文"));
    expect(disclosure?.open).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "已筛选当前节点 · 查看全部 ×" }));
    expect(clearFilter).toHaveBeenCalledOnce();
  });

  it("groups a broadcast by its displayed group and skips recipient session actions", () => {
    const broadcasts = buildDisplayCommunications([
      { ...items[1]!, id: "group-1", broadcast: true },
      { ...items[1]!, id: "group-2", broadcast: true, to: "beta", createdAt: "2026-12-02T12:00:00Z" },
    ], { sessionTitles });
    render(<ResearchCommExplorer rows={broadcasts} onOpenSession={vi.fn()} onLocateNode={vi.fn()} />);
    const rail = within(screen.getByRole("navigation", { name: "通信对话" }));
    expect(rail.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(rail.getByRole("button", { name: /全组.*已有端点盘点|已有端点盘点.*全组/ }));
    expect(messageStream().getAllByRole("article")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "全组 ↗" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在拓扑定位 全组" })).toBeNull();
  });
});
