import { LayerPortal } from "@blackbelt-technology/pi-dashboard-client-utils/LayerPortal";
import { useEscapeDismiss } from "@blackbelt-technology/pi-dashboard-client-utils/escape-stack";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./context-usage-ring.css";

interface Props {
  contextUsage: { tokens: number | null; contextWindow?: number };
  cacheRead?: number;
  onCompact?: () => void;
}

const label = "上下文窗口占用";

function ContextUsagePopover({ anchor, id, tokens, contextWindow, used, percent, tone, cacheRead, onCompact, onClose }: {
  anchor: HTMLButtonElement;
  id: string;
  tokens: number;
  contextWindow: number;
  used: number;
  percent: number;
  tone: string;
  cacheRead?: number;
  onCompact?: () => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEscapeDismiss(true, onClose);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const edge = 8;
      panel.style.maxHeight = `${Math.max(0, window.innerHeight - edge * 2)}px`;
      panel.style.left = `${Math.round(Math.max(edge, Math.min(rect.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - edge)))}px`;
      panel.style.top = `${Math.round(Math.max(edge, Math.min(rect.top - panel.offsetHeight - 6, window.innerHeight - panel.offsetHeight - edge)))}px`;
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(panel);
    observer?.observe(anchor);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      observer?.disconnect();
    };
  }, [anchor]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    (panel.querySelector<HTMLButtonElement>("button") ?? panel).focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !anchor.contains(event.target)) onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      if ((panel.contains(document.activeElement) || document.activeElement === document.body) && anchor.isConnected) {
        anchor.focus({ preventScroll: true });
      }
    };
  }, [anchor, onClose]);

  return <LayerPortal>
    <div ref={panelRef} id={id} role="dialog" aria-label={label} tabIndex={-1} data-tone={tone}
      className="context-usage-popover z-popover" style={{ position: "fixed" }}>
      <div className="context-usage-summary"><strong>{label}</strong><span>{used.toFixed(1)}%</span></div>
      <div className="context-usage-track" aria-hidden="true"><span style={{ width: `${percent}%` }} /></div>
      <dl className="context-usage-details">
        <dt>已用</dt><dd>{tokens.toLocaleString("zh-CN")} / {contextWindow.toLocaleString("zh-CN")}</dd>
        <dt>剩余</dt><dd>{Math.max(0, contextWindow - tokens).toLocaleString("zh-CN")}</dd>
        <dt>缓存读取</dt><dd>{cacheRead?.toLocaleString("zh-CN") ?? "—"}</dd>
      </dl>
      {onCompact && <div className="context-usage-actions"><button type="button" onClick={() => {
        onClose();
        onCompact();
      }}>压缩 /compact</button></div>}
    </div>
  </LayerPortal>;
}

export function ContextUsageRing({ contextUsage: { tokens, contextWindow }, cacheRead, onCompact }: Props) {
  const anchor = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const available = tokens != null && Number.isFinite(tokens) && tokens >= 0
    && contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0;
  useEffect(() => { if (!available) setOpen(false); }, [available]);
  if (!available) return null;

  const used = tokens / contextWindow * 100;
  const percent = Math.max(0, Math.min(100, used));
  const tone = used > 85 ? "bad" : used > 70 ? "caution" : "good";
  return <>
    <button type="button" className="context-usage-ring" ref={anchor} title={label} data-tone={tone}
      aria-label={`${label} ${Math.round(used)}%`} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)}>
      <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" strokeWidth="2.4">
        <circle cx="10" cy="10" r="7.2" stroke="var(--border-secondary)" />
        <circle cx="10" cy="10" r="7.2" pathLength="100" stroke="var(--context-usage-color)" opacity={percent === 0 ? 0 : 1}
          transform="rotate(-90 10 10)" strokeLinecap="round" strokeDasharray="100" strokeDashoffset={100 - percent} />
      </svg>
      <span>{Math.round(used)}%</span>
    </button>
    {open && anchor.current && <ContextUsagePopover anchor={anchor.current} id={id} tokens={tokens} contextWindow={contextWindow}
      used={used} percent={percent} tone={tone} cacheRead={cacheRead} onCompact={onCompact} onClose={close} />}
  </>;
}
