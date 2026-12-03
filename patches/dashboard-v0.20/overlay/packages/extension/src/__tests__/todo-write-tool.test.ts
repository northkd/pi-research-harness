import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { registerTodoWriteTool } from "../todo-write-tool.js";

const pending = { content: "Confirm results", status: "pending" };

function registeredTool() {
  const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
  registerTodoWriteTool({ registerTool } as unknown as ExtensionAPI);
  expect(registerTool).toHaveBeenCalledTimes(1);
  return registerTool.mock.calls[0][0];
}

describe("todo_write", () => {
  it("registers a declarative checklist and acknowledges exact counts without using the context", async () => {
    const tool = registeredTool();
    expect(tool.name).toBe("todo_write");
    expect(tool.label).toBe("Plan / Todos");
    expect(tool.promptSnippet).toContain("3+");
    expect(tool.promptGuidelines?.join(" ")).toContain("complete updated list");
    const params = { title: "  Verify endpoints  ", todos: [
      { content: " Read inputs ", status: "completed" },
      { content: "Check endpoints", status: "in_progress", activeForm: " 正在核对端点数据 " },
      pending,
    ] };
    expect(Value.Check(tool.parameters, params)).toBe(true);
    const ctx = new Proxy({}, { get() { throw new Error("Context should be unused"); } });
    const result = await tool.execute("call", params, undefined, undefined, ctx as never);
    const expected = { ok: true, total: 3, completed: 1, inProgress: 1 };
    expect(result.details).toEqual(expected);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);

    const next = await tool.execute("next", { todos: [pending] }, undefined, undefined, ctx as never);
    expect(next.details).toEqual({ ok: true, total: 1, completed: 0, inProgress: 0 });
  });

  it("accepts up to 30 items", async () => {
    const tool = registeredTool();
    const result = await tool.execute("call", { todos: Array.from({ length: 30 }, () => pending) }, undefined, undefined, {} as never);
    expect(result.details).toEqual({ ok: true, total: 30, completed: 0, inProgress: 0 });
  });

  it.each([
    ["missing input", undefined],
    ["empty list", { todos: [] }],
    ["too many items", { todos: Array.from({ length: 31 }, () => pending) }],
    ["empty item", { todos: [null] }],
    ["blank content", { todos: [{ ...pending, content: "  " }] }],
    ["unknown status", { todos: [{ ...pending, status: "done" }] }],
    ["invalid active form", { todos: [{ ...pending, activeForm: 1 }] }],
    ["blank active form", { todos: [{ ...pending, activeForm: "  " }] }],
    ["blank title", { title: "  ", todos: [pending] }],
    ["two active items", { todos: [pending, pending].map(item => ({ ...item, status: "in_progress" })) }],
  ])("rejects %s with a JSON error", async (_label, params) => {
    const result = await registeredTool().execute("call", params, undefined, undefined, {} as never);
    expect(result.details).toEqual({ ok: false, error: expect.any(String) });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.details) }]);
  });
});
