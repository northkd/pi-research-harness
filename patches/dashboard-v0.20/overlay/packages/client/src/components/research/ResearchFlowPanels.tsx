import { mdiMagnify } from "@mdi/js";
import { Icon } from "@mdi/react";
import type { ReactNode } from "react";
import { isResearchEvidencePath } from "./research-agent-labels.js";
import "./research-comm-blackboard.css";

const shortTime = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const fullTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function FlowTime({ value, full = false }: { value: string; full?: boolean }) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? <time dateTime={value} title={value}>{(full ? fullTime : shortTime).format(time)}</time> : null;
}

export function flowEvidencePaths(paths: readonly string[]) {
  return [...new Set(paths.filter(isResearchEvidencePath))];
}

export function FlowEvidence({ paths, onOpen }: { paths: readonly string[]; onOpen?: (path: string) => void }) {
  const files = flowEvidencePaths(paths);
  if (!files.length) return null;
  return <div className="flow-evidence">{files.map(path => {
    const name = path.split("/").at(-1) || path;
    return onOpen ? <button type="button" key={path} className="flow-file" title={path} onClick={() => onOpen(path)}>{name}</button>
      : <span key={path} className="flow-file" title={path}>{name}</span>;
  })}</div>;
}

export function FlowSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className="flow-panel-search">
    <Icon path={mdiMagnify} size={0.58} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={label} value={value} onChange={event => onChange(event.target.value)} />
  </label>;
}

export function FlowFilterPill({ label, count, active, tone, onClick }: {
  label: string; count: number; active: boolean; tone?: string; onClick: () => void;
}) {
  return <button type="button" className="flow-filter-pill" data-tone={tone} aria-pressed={active} onClick={onClick}>
    {tone && <span className="flow-semantic-dot" aria-hidden="true" />}
    {label} <span className="flow-pill-count">({count})</span>
  </button>;
}

export function FlowBadge({ tone, children }: { tone?: string; children: ReactNode }) {
  return <span className="flow-panel-badge" data-tone={tone}>{children}</span>;
}
