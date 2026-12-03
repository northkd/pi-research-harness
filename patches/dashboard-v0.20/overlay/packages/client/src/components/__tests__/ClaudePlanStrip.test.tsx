import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlanItem } from "../../lib/chat/session-plan.js";
import { ClaudePlanStrip } from "../chat/ClaudePlanStrip.js";

afterEach(cleanup);

const items: PlanItem[] = [
  { id: "done", content: "读取数据", status: "completed" },
  { id: "active", content: "核对端点数据", activeForm: "正在核对端点数据", status: "in_progress" },
  { id: "pending", content: "编写报告", status: "pending" },
  { id: "queued", content: "同步结果", status: "queued" },
  { id: "blocked", content: "等待数据", status: "blocked" },
  { id: "failed", content: "生成图表", status: "failed" },
  { id: "cancelled", content: "上传副本", status: "cancelled" },
];

describe("ClaudePlanStrip", () => {
  it("opens active work, displays counts and exposes status text in the checklist", () => {
    render(<ClaudePlanStrip title="端点计划" items={items} />);
    const header = screen.getByRole("button", { name: /端点计划/ });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(header.textContent).toContain("正在核对端点数据");
    expect(header.textContent).toContain("1/6");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("17");
    const list = within(screen.getByRole("list"));
    expect(list.getAllByRole("listitem").map(item => item.dataset.status)).toEqual(items.map(item => item.status));
    expect(list.getByText("受阻")).toBeTruthy();
    expect(list.getByText("失败")).toBeTruthy();
    expect(list.getByText("正在核对端点数据")).toBeTruthy();
  });

  it("collapses completed work by default and lets keyboard-focusable rows run their action", () => {
    const onSelectItem = vi.fn();
    render(<ClaudePlanStrip items={items.slice(0, 1)} onSelectItem={onSelectItem} controls={<button type="button">完整待办</button>} />);
    const header = screen.getByRole("button", { name: /全部步骤已完成/ });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("button", { name: "完整待办" })).toBeTruthy();

    header.focus();
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    const row = screen.getByRole("button", { name: /读取数据/ });
    row.focus();
    expect(document.activeElement).toBe(row);
    fireEvent.click(row);
    expect(onSelectItem).toHaveBeenCalledWith(items[0]);
    fireEvent.click(header);
    expect(screen.queryByRole("button", { name: /读取数据/ })).toBeNull();
  });

  it("updates the headline as work advances and keeps a manual collapse", () => {
    const { rerender } = render(<ClaudePlanStrip items={[items[2]]} />);
    const header = screen.getByRole("button", { name: /编写报告/ });
    fireEvent.click(header);
    rerender(<ClaudePlanStrip items={[items[1], items[2]]} />);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(header.textContent).toContain("正在核对端点数据");
  });
});
