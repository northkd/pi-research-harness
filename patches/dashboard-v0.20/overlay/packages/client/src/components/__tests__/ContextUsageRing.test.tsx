import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextUsageRing } from "../chat/ContextUsageRing.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("ContextUsageRing", () => {
  it("shows accurate usage and token details in a portaled popover", () => {
    const view = render(<ContextUsageRing contextUsage={{ tokens: 282086, contextWindow: 500000 }} cacheRead={250000} />);
    const trigger = screen.getByRole("button", { name: "上下文窗口占用 56%" });
    expect(trigger.querySelector("svg")?.getAttribute("width")).toBe("16");
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "上下文窗口占用" });
    expect(view.container.contains(dialog)).toBe(false);
    expect(dialog.className).toContain("z-popover");
    expect(dialog.style.position).toBe("fixed");
    expect(dialog.textContent).toContain("56.4%");
    expect(dialog.textContent).toContain("282,086 / 500,000");
    expect(dialog.textContent).toContain("217,914");
    expect(dialog.textContent).toContain("250,000");
    expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
    expect(screen.queryByRole("button", { name: "压缩 /compact" })).toBeNull();
  });

  it("closes with Escape, restores trigger focus, and dismisses outside presses", () => {
    render(<ContextUsageRing contextUsage={{ tokens: 0, contextWindow: 500000 }} />);
    const trigger = screen.getByRole("button", { name: "上下文窗口占用 0%" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog")).toBe(document.activeElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole("dialog"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes and compacts once while keeping missing cache usage explicit", () => {
    const compact = vi.fn();
    render(<ContextUsageRing contextUsage={{ tokens: 282086, contextWindow: 500000 }} onCompact={compact} />);
    fireEvent.click(screen.getByRole("button", { name: "上下文窗口占用 56%" }));
    expect(screen.getByRole("dialog").textContent).toContain("缓存读取—");
    fireEvent.click(screen.getByRole("button", { name: "压缩 /compact" }));
    expect(compact).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    [0, "good", "0", "100"],
    [70, "good", "70", "30"],
    [71, "caution", "71", "29"],
    [85, "caution", "85", "15"],
    [86, "bad", "86", "14"],
    [141, "bad", "100", "0"],
  ])("uses the correct tone and clamps progress at %s percent", (tokens, tone, progress, offset) => {
    render(<ContextUsageRing contextUsage={{ tokens, contextWindow: 100 }} />);
    const trigger = screen.getByRole("button", { name: `上下文窗口占用 ${tokens}%` });
    expect(trigger.getAttribute("data-tone")).toBe(tone);
    expect(trigger.querySelector("circle[pathLength]")?.getAttribute("stroke-dashoffset")).toBe(offset);
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog").querySelector<HTMLElement>(".context-usage-track > span")?.style.width).toBe(`${progress}%`);
  });

  it.each([
    { tokens: null, contextWindow: 500000 },
    { tokens: NaN, contextWindow: 500000 },
    { tokens: -1, contextWindow: 500000 },
    { tokens: 1 },
    { tokens: 1, contextWindow: 0 },
    { tokens: 1, contextWindow: -1 },
    { tokens: 1, contextWindow: Infinity },
  ])("omits unavailable usage %j", contextUsage => {
    const view = render(<ContextUsageRing contextUsage={contextUsage} />);
    expect(view.container.childElementCount).toBe(0);
  });

  it("anchors above the ring and clamps to viewport edges on resize", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 600, bottom: 625, left: 1000, right: 1050 } as DOMRect);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(310);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
    const view = render(<ContextUsageRing contextUsage={{ tokens: 1, contextWindow: 100 }} />);
    fireEvent.click(screen.getByRole("button", { name: "上下文窗口占用 1%" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.top).toBe("394px");
    expect(dialog.style.left).toBe(`${window.innerWidth - 310 - 8}px`);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 25, left: -10, right: 40 } as DOMRect);
    fireEvent(window, new Event("resize"));
    expect(dialog.style.top).toBe("8px");
    expect(dialog.style.left).toBe("8px");
    view.rerender(<ContextUsageRing contextUsage={{ tokens: null, contextWindow: 100 }} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(<ContextUsageRing contextUsage={{ tokens: 1, contextWindow: 100 }} />);
    expect(screen.getByRole("button", { name: "上下文窗口占用 1%" }).getAttribute("aria-expanded")).toBe("false");
  });
});
