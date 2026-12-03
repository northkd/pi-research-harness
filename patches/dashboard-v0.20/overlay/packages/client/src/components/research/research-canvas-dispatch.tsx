import { useEffect, useRef, useState, type RefObject } from "react";
import type { CanvasNode, CanvasSize } from "./research-agent-canvas-layout.js";
import type { TopologyDispatchTarget, TopologyRouterInfo } from "./research-plan-topology.js";
import type { CollaborationRouterDecision } from "./use-research-collaboration.js";

interface DispatchWave {
  key: number;
  pulse: boolean;
  fallbackUsed: boolean;
  decision?: CollaborationRouterDecision;
  outboundIds: string[];
  returnIds: string[];
}

export const MAX_DISPATCH_TARGETS = 8;
const OBSERVER_PULSE_MS = 140;
const OUTBOUND_MS = 760;
const RETURN_MS = 620;
const FALLBACK_MS = 420;
const WAVE_MS = 4100;
const prefersReducedMotion = "(prefers-reduced-motion: reduce)";

export function researchWirePath(from: CanvasNode, to: CanvasNode): string {
  const fromY = from.y + from.height / 2;
  const toY = to.y + to.height / 2;
  if (from.x + from.width <= to.x || to.x + to.width <= from.x) {
    const forwards = from.x < to.x;
    const fromX = forwards ? from.x + from.width : from.x;
    const toX = forwards ? to.x : to.x + to.width;
    const mid = (fromX + toX) / 2;
    return `M ${fromX} ${fromY} C ${mid} ${fromY}, ${mid} ${toY}, ${toX} ${toY}`;
  }
  const down = fromY < toY;
  const y1 = down ? from.y + from.height : from.y;
  const y2 = down ? to.y : to.y + to.height;
  const x1 = from.x + from.width / 2;
  const x2 = to.x + to.width / 2;
  const mid = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
}

export function researchDispatchPath(observer: CanvasNode, target: CanvasNode, back = false): string {
  const from = `${observer.x + observer.width} ${observer.y + observer.height * 0.45}`;
  const to = `${target.x} ${target.y + 22}`;
  const span = target.x - observer.x - observer.width;
  const crest = Math.max(8, observer.y + 20 - Math.min(48, span * 0.08));
  const lift = `${observer.x + observer.width + span * 0.38} ${crest}`;
  const gutter = `${target.x - 12} ${crest}`;
  return back ? `M ${to} C ${gutter}, ${lift}, ${from}` : `M ${from} C ${lift}, ${gutter}, ${to}`;
}

export function useResearchDispatchWave(info: TopologyRouterInfo | null, visible: boolean) {
  const [wave, setWave] = useState<DispatchWave | null>(null);
  const seenDecisions = useRef(new Set<string>());
  const seenTargets = useRef<Map<string, TopologyDispatchTarget> | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    if (!visible || !info) return;
    const previous = seenTargets.current;
    seenTargets.current = new Map(info.targets.map(target => [target.key, target]));
    const newDecision = info.recentDecisions.find(decision => !seenDecisions.current.has(decision.decisionId));
    for (const decision of info.recentDecisions) seenDecisions.current.add(decision.decisionId);
    // The first snapshot is history. Start flying packets when the feed changes.
    if (!previous) return;
    const outbound: TopologyDispatchTarget[] = [];
    const completed: TopologyDispatchTarget[] = [];
    for (const target of info.targets) {
      const before = previous.get(target.key);
      const justDispatched = (target.decisionId && before && target.decisionId !== before.decisionId)
        || (newDecision && target.decisionId === newDecision.decisionId)
        || (!before && (target.status === "active" || target.status === "queued"))
        || (before?.status === "queued" && target.status === "active");
      if (justDispatched) outbound.push(target);
      if (target.status === "done" && (justDispatched || (before && before.status !== "done"))) completed.push(target);
    }

    if (!newDecision && !outbound.length && !completed.length) return;
    const decision = newDecision ?? info.recentDecisions.find(entry => outbound.some(target => target.decisionId === entry.decisionId));
    const outboundIds = outbound.slice(0, MAX_DISPATCH_TARGETS).map(target => target.id);
    const completedIds = completed.map(target => target.id);
    const featuredIds = [...new Set([...outboundIds, ...completedIds])].slice(0, MAX_DISPATCH_TARGETS);
    const returnIds = completedIds.filter(id => featuredIds.includes(id));
    setWave({ key: ++sequence.current, pulse: !!newDecision || outboundIds.length > 0, decision,
      fallbackUsed: decision?.fallbackUsed ?? false, outboundIds, returnIds });
  }, [info, visible]);

  useEffect(() => {
    if (!wave) return;
    const timer = window.setTimeout(() => setWave(null), WAVE_MS);
    return () => window.clearTimeout(timer);
  }, [wave]);

  const replay = (decisionId?: string) => {
    if (!info) return [];
    const decision = decisionId
      ? info.recentDecisions.find(entry => entry.decisionId === decisionId)
      : info.recentDecisions.find(entry => info.targets.some(target => target.decisionId === entry.decisionId)) ?? info.latestDecision;
    const matching = info.targets.filter(target => decision && target.decisionId === decision.decisionId);
    const targets = (decisionId || matching.length ? matching : info.targets).slice(0, MAX_DISPATCH_TARGETS);
    const outboundIds = targets.map(target => target.id);
    setWave({ key: ++sequence.current, pulse: true, fallbackUsed: decision?.fallbackUsed ?? false, decision: decision ?? undefined, outboundIds,
      returnIds: targets.filter(target => target.status === "done").map(target => target.id) });
    return outboundIds;
  };
  return { wave: visible ? wave : null, replay };
}

export function DispatchBird() {
  return <g className="rt-bird">
    <path fill="currentColor" d="M-17 9-5 0C0-6 7-6 12-2l6 2-6 2C8 8 1 10-5 6l-8 5 2-5z" />
    <path className="rt-wing" fill="currentColor" d="M1 4C-8 3-14-4-16-11-8-10 0-7 7 0L1 4z" />
    <path fill="var(--bg-primary)" d="M-5 3c3 4 9 4 14 0L7 7C1 10-2 7-5 3z" />
    <circle fill="var(--bg-primary)" cx="10" cy="-1.5" r="1" />
  </g>;
}

function Packet({ path, begin, duration, back = false, carrier = false }: {
  path: string; begin: number; duration: number; back?: boolean; carrier?: boolean;
}) {
  return <g visibility="hidden">
    <set attributeName="visibility" to="visible" begin={`${begin}ms`} dur={`${duration}ms`} />
    <animateMotion path={path} begin={`${begin}ms`} dur={`${duration}ms`} rotate="auto" />
    <circle r={back ? 4.6 : 3.4} className={back ? "pkt back" : "pkt"} />
    {carrier && <g className="rt-flier" transform="translate(0,-9) scale(.74)"><DispatchBird /></g>}
  </g>;
}

function flightDelay(wave: DispatchWave, index: number): number {
  return OBSERVER_PULSE_MS + (wave.fallbackUsed ? FALLBACK_MS : 0) + Math.min(360, index * 58);
}

export function ResearchDispatchSky({ wave, hub, nodes, size, worldRef }: {
  wave: DispatchWave | null;
  hub?: CanvasNode;
  nodes: ReadonlyMap<string, CanvasNode>;
  size: CanvasSize;
  worldRef: RefObject<HTMLDivElement | null>;
}) {
  const [reduced, setReduced] = useState(() => window.matchMedia?.(prefersReducedMotion).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(prefersReducedMotion);
    if (!media) return;
    const change = () => setReduced(media.matches);
    change();
    media.addEventListener?.("change", change);
    return () => media.removeEventListener?.("change", change);
  }, []);

  useEffect(() => {
    if (!wave || reduced || !worldRef.current) return;
    const world = worldRef.current;
    const timers: number[] = [];
    const marks: Array<{ node: HTMLElement; animation: string }> = [];
    const mark = (id: string, animation: string, delay: number) => {
      timers.push(window.setTimeout(() => {
        const element = [...world.querySelectorAll<HTMLElement>("[data-topology-node]")].find(node => node.dataset.topologyNode === id);
        if (!element) return;
        element.classList.add(animation);
        marks.push({ node: element, animation });
        timers.push(window.setTimeout(() => element.classList.remove(animation), 480));
      }, delay));
    };
    if (wave.pulse) mark("router-hub", "tick", 0);
    if (wave.fallbackUsed) mark("router-hub", "hit", OBSERVER_PULSE_MS);
    wave.outboundIds.forEach((id, index) => mark(id, "land", flightDelay(wave, index) + OUTBOUND_MS));
    return () => {
      timers.forEach(timer => window.clearTimeout(timer));
      marks.forEach(({ node, animation }) => node.classList.remove(animation));
    };
  }, [reduced, wave, worldRef]);

  const returnStart = wave?.outboundIds.length
    ? flightDelay(wave, wave.outboundIds.length - 1) + OUTBOUND_MS + 130
    : wave?.pulse ? OBSERVER_PULSE_MS : 0;
  const routes = wave ? new Set([...wave.outboundIds, ...wave.returnIds]) : [];
  return <svg key={wave?.key ?? "idle"} aria-hidden="true" data-testid="research-dispatch-sky" data-wave={wave?.key}
    className="rt-sky" width={size.width} height={size.height}>
    {wave && !reduced && hub && <>
      {[...routes].map(id => {
        const target = nodes.get(id);
        return target && <path key={id} className="rt-dispatch-arc fx-progress" d={researchDispatchPath(hub, target)} />;
      })}
      {wave.outboundIds.map((id, index) => {
        const target = nodes.get(id);
        return target && <Packet key={id} path={researchDispatchPath(hub, target)} begin={flightDelay(wave, index)} duration={OUTBOUND_MS} carrier={index === 0} />;
      })}
      {wave.returnIds.map((id, index) => {
        const target = nodes.get(id);
        const start = returnStart + Math.min(300, index * 48);
        return target && <Packet key={id} path={researchDispatchPath(hub, target, true)} begin={start} duration={RETURN_MS} back />;
      })}
    </>}
  </svg>;
}
