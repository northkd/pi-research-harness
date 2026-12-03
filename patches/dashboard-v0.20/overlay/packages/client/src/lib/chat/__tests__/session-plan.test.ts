import { replayEntriesAsEvents } from "@blackbelt-technology/pi-dashboard-shared/state-replay.js";
import { describe, expect, it } from "vitest";
import { createInitialState, reduceEvent, type ChatMessage } from "../event-reducer.js";
import { extractSessionTodoPlan } from "../session-plan.js";

const todos = [{ content: "  核对端点数据  ", status: "in_progress", activeForm: "  正在核对端点数据  " }];

function toolRow(toolName: string, args: Record<string, unknown>, fields: Partial<ChatMessage> = {}): ChatMessage {
  return { id: toolName, role: "toolResult", content: toolName, toolName, args, timestamp: 1, ...fields };
}

describe("extractSessionTodoPlan", () => {
  it("extracts the checklist as soon as a live call starts", () => {
    const state = reduceEvent(createInitialState(), {
      eventType: "tool_execution_start", timestamp: 1,
      data: { toolCallId: "live", toolName: "todo_write", args: { title: "  端点  ", todos } },
    }, { isLive: true });
    expect(extractSessionTodoPlan(state.messages)).toEqual({
      title: "端点",
      items: [{ id: "0", content: "核对端点数据", status: "in_progress", activeForm: "正在核对端点数据" }],
    });
  });

  it("replaces the entire checklist from replayed JSONL with the latest Codex plan", () => {
    const calls = [
      { id: "one", name: "TodoWrite", arguments: { todos } },
      { id: "two", name: "update_plan", arguments: JSON.stringify({ explanation: "Done", plan: [{ step: " Publish ", status: "completed" }] }) },
    ];
    const entries = calls.flatMap(call => [
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", ...call }] } },
      { type: "message", message: { role: "toolResult", toolCallId: call.id, toolName: call.name, content: "Plan updated" } },
    ]);
    let state = createInitialState();
    for (const { event } of replayEntriesAsEvents("s1", entries)) state = reduceEvent(state, event);
    expect(extractSessionTodoPlan(state.messages)?.items).toEqual([{ id: "0", content: "Publish", status: "completed" }]);
  });

  it("skips unrelated, rejected and malformed calls even when newer", () => {
    const first = toolRow("TodoWrite", { todos });
    const list = [first,
      toolRow("todo_write", { todos }, { toolStatus: "error" }),
      toolRow("todo_write", { todos }, { toolStatus: "complete", toolDetails: { ok: false } }),
      toolRow("todo_write", { todos: [null] }),
      toolRow("todo_write", { todos: [...todos, { content: "  ", status: "pending" }] }),
      toolRow("TodoWrite", { todos: [] }),
      toolRow("todo_write", { todos: [...todos, ...todos] }),
      toolRow("todo_write", { todos: Array.from({ length: 31 }, () => ({ content: "Later", status: "pending" })) }),
      toolRow("update_plan", { plan: [{ step: "Next", status: "unknown" }] }),
      toolRow("bash", { todos }),
      toolRow("TodoWrite", { todos }, { role: "user" }),
    ];
    expect(extractSessionTodoPlan(list)).toEqual(extractSessionTodoPlan([first]));
    expect(extractSessionTodoPlan(list.slice(1))).toBeNull();
    expect(extractSessionTodoPlan([])).toBeNull();
  });
});
