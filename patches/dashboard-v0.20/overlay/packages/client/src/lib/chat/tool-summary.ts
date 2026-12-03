/**
 * One-line human summaries for tool calls (`$ <cmd>`, `Read <path>`, …).
 *
 * Single source of truth shared by `ToolCallStep`, `CollapsedToolGroup`, and
 * `ToolBurstGroup` (the live-command chip). Previously duplicated: a rich map
 * in `ToolCallStep` and a bare `bash/read/edit/write` map in
 * `CollapsedToolGroup`, so `grep`/`git`/`glob`/`kb_search` degraded to a bare
 * tool name in the collapsed surfaces. DRY, one map. See change:
 * group-tool-call-bursts.
 */

import {
  mdiAccountQuestionOutline,
  mdiCodeBraces,
  mdiConsoleLine,
  mdiDatabaseSearchOutline,
  mdiFileDocumentOutline,
  mdiFilePlusOutline,
  mdiFolderSearchOutline,
  mdiFormatListChecks,
  mdiFormatListBulleted,
  mdiMagnify,
  mdiPencil,
  mdiRobotOutline,
  mdiSourceBranch,
  mdiWeb,
  mdiWrenchOutline,
} from "@mdi/js";
import { t } from "../i18n/i18n.js";
import { isPlanTool, parseTodoPlan } from "./session-plan.js";

const COMM_OPAQUE_ID_RE = /^(?:(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,}|#[0-9a-f]{6,})$/i;
const COMM_EMBEDDED_ID_RE = /(?<![a-z0-9])(?:(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|#[0-9a-f]{6,})(?![a-z0-9])/gi;

export const toolSummaries: Record<string, (args?: Record<string, unknown>) => string> = {
  read: (args) => `Read ${args?.path ?? t("common.file", undefined, "file")}`,
  bash: (args) => `$ ${String(args?.command ?? "")}`,
  edit: (args) => `Edit ${args?.path ?? t("common.file", undefined, "file")}`,
  write: (args) => `Write ${args?.path ?? t("common.file", undefined, "file")}`,
  grep: (args) => `Grep ${args?.pattern ?? ""}`,
  glob: (args) => `Glob ${args?.pattern ?? args?.glob ?? ""}`.trim(),
  find: (args) => `Find ${args?.glob ?? ""}`,
  ls: (args) => `ls ${args?.path ?? "."}`,
  git: (args) => `git ${String(args?.command ?? args?.args ?? "")}`.trim(),
  kb_search: (args) => `kb_search ${String(args?.query ?? "")}`.trim(),
  ask_user: (args) => `${String(args?.title ?? "ask_user")}`,
  research_communication: (args) => {
    const to = typeof args?.to === "string" ? args.to.trim() : "";
    const recipient = to === "parent" ? "父 Agent" : to === "peers" ? "全组同级" : (!to || COMM_OPAQUE_ID_RE.test(to) ? "协作 Agent" : to);
    const action = args?.action;
    const label = action === "pending" ? "查看待处理通信" : action === "ack" ? "确认消息"
      : action === "reply" ? "回复" : action === "report" ? "汇报" : "发消息";
    const summary = typeof args?.summary === "string" ? args.summary.replace(COMM_EMBEDDED_ID_RE, "协作 Agent").replace(/\s+/g, " ").trim() : "";
    const brief = Array.from(summary);
    return [label, to && `给${recipient}`, brief.length > 40 ? `${brief.slice(0, 39).join("")}…` : summary].filter(Boolean).join(" · ");
  },
  Agent: (args) => `${args?.subagent_type ?? "Agent"}: ${String(args?.description ?? "")}`,
  get_subagent_result: (args) => `Get result: ${String(args?.agent_id ?? "")}`,
  steer_subagent: (args) => `Steer: ${String(args?.agent_id ?? "")}`,
  ctx_execute: (args) => `ctx_execute ${String(args?.language ?? "")}`.trim(),
  ctx_execute_file: (args) => `ctx_execute_file ${String(args?.path ?? "")}`.trim(),
  ctx_batch_execute: (args) =>
    `ctx_batch_execute ${Array.isArray(args?.commands) ? `${args.commands.length} cmds` : ""}`.trim(),
  ctx_search: (args) =>
    `ctx_search ${Array.isArray(args?.queries) ? `${args.queries.length} queries` : ""}`.trim(),
  ctx_index: (args) => `ctx_index ${String(args?.source ?? args?.path ?? "")}`.trim(),
  ctx_fetch_and_index: (args) => `ctx_fetch_and_index ${String(args?.url ?? args?.source ?? "")}`.trim(),
  ctx_insight: () => `ctx_insight`,
};

export function getSummary(toolName: string, args?: Record<string, unknown>): string {
  if (isPlanTool(toolName)) {
    const plan = parseTodoPlan(args);
    const completed = plan?.items.filter(item => item.status === "completed").length;
    return plan ? `更新计划 · ${completed}/${plan.items.length} 完成` : "更新计划";
  }
  const fn = toolSummaries[toolName];
  if (fn) return fn(args);
  return toolName;
}

/**
 * `toolName → mdi icon path` for the per-kind breakdown chips + single-member
 * header glyph. Unknown kinds fall back to a generic wrench. Keys mirror the
 * `toolSummaries` map above (same tool-name space). See change:
 * enhance-tool-call-grouping.
 */
export const toolIcons: Record<string, string> = {
  read: mdiFileDocumentOutline,
  bash: mdiConsoleLine,
  edit: mdiPencil,
  write: mdiFilePlusOutline,
  grep: mdiMagnify,
  glob: mdiFolderSearchOutline,
  find: mdiFolderSearchOutline,
  ls: mdiFolderSearchOutline,
  git: mdiSourceBranch,
  kb_search: mdiDatabaseSearchOutline,
  ask_user: mdiAccountQuestionOutline,
  research_communication: mdiRobotOutline,
  Agent: mdiRobotOutline,
  get_subagent_result: mdiRobotOutline,
  steer_subagent: mdiRobotOutline,
  ctx_execute: mdiCodeBraces,
  ctx_execute_file: mdiCodeBraces,
  ctx_batch_execute: mdiCodeBraces,
  ctx_search: mdiDatabaseSearchOutline,
  ctx_index: mdiDatabaseSearchOutline,
  ctx_fetch_and_index: mdiWeb,
  ctx_insight: mdiFormatListBulleted,
};

/** mdi icon path for a tool kind; generic wrench for unknown kinds. */
export function getToolIcon(toolName: string): string {
  if (isPlanTool(toolName)) return mdiFormatListChecks;
  return toolIcons[toolName] ?? mdiWrenchOutline;
}
