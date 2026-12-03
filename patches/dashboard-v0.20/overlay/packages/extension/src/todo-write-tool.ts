import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

const parameters = Type.Object({
  todos: Type.Array(Type.Object({
    content: Type.String({ minLength: 1, description: "Short, actionable task." }),
    status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
    activeForm: Type.Optional(Type.String({ minLength: 1, description: "Present progressive label for the active task." })),
  }), { minItems: 1, maxItems: 30 }),
  title: Type.Optional(Type.String({ minLength: 1, description: "Short plan heading." })),
});

function acknowledgePlan(params: unknown) {
  if (!Value.Check(parameters, params)) {
    return { ok: false, error: "Provide 1–30 todos with text content and a status of pending, in_progress, or completed." };
  }
  if (params.title?.trim() === "" || params.todos.some(todo => !todo.content.trim() || todo.activeForm?.trim() === "")) {
    return { ok: false, error: "Todo content, title and activeForm must contain text when supplied." };
  }
  const inProgress = params.todos.filter(todo => todo.status === "in_progress").length;
  if (inProgress > 1) return { ok: false, error: "Keep at most one todo in_progress." };
  return { ok: true, total: params.todos.length, completed: params.todos.filter(todo => todo.status === "completed").length, inProgress };
}

/** The dashboard reads this declaration from ordinary tool events and transcript replay. */
export function registerTodoWriteTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "todo_write",
    label: "Plan / Todos",
    description: "Replace the live checklist for this session and continue working.",
    promptSnippet: "Show a live progress checklist for non-trivial tasks with 3+ steps.",
    promptGuidelines: [
      "Use todo_write on non-trivial tasks with 3+ steps so the user can follow progress.",
      "Keep items short and actionable. Give the active item a present progressive activeForm, for example '正在核对端点数据'.",
      "Keep at most one item in_progress. Mark each step completed as soon as you finish it.",
      "Always send the complete updated list. Each call replaces the previous checklist.",
    ],
    parameters,
    async execute(_toolCallId: string, params: unknown) {
      const details = acknowledgePlan(params);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
}
