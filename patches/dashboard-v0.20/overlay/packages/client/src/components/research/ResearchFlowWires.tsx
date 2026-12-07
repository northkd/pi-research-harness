import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FlowEdge } from "./research-flow-graph.js";
import { clamp, flowEdgePath, type FlowGeometry, type FlowLayoutMode } from "./research-flow-layout.js";

export interface PositionedFlowWire extends FlowEdge {
  path: string;
  key: string;
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const PAUSE_MS = 340;

export function buildFlowWires(geometry: FlowGeometry, edges: FlowEdge[], mode: FlowLayoutMode): PositionedFlowWire[] {
  return edges.map((edge, index) => ({
    ...edge,
    path: flowEdgePath(
      edge,
      geometry.positions.get(edge.from)!,
      geometry.positions.get(edge.to)!,
      index,
      mode,
      (edge.kind === "route" || edge.kind === "supervise") ? geometry.routeGutters.get(edge.to) : undefined,
    ),
    key: JSON.stringify([edge.kind, edge.from, edge.to]),
  }));
}

function wireHighlight(from: string, to: string, focusId?: string): "lit" | "dim" | undefined {
  if (!focusId) return undefined;
  return focusId === from || focusId === to ? "lit" : "dim";
}

/** Magpie-inspired carrier pigeon silhouette: beak tip sits at (0, 0) carrying the packet dot. */
function CarrierPigeonGeometry() {
  return <g transform="scale(0.8) translate(-6.5 3.2)">
    <path className="wing far" d="M-14.5 -3.4C-16.5 -9.5 -14.2 -15 -8.6 -18.6C-9.4 -12.6 -9.6 -7.4 -9.2 -3.2Z" />
    <path className="tail" d="M-31.5 3.1L-18.6 -1.8L-17.4 1.2L-30.8 4.6Z" />
    <ellipse className="body" cx="-12.2" cy="-1.4" rx="7.6" ry="3.9" />
    <ellipse className="belly" cx="-12.8" cy="0.4" rx="4.3" ry="1.6" />
    <circle className="body" cx="-4.9" cy="-3.7" r="3.1" />
    <path className="body" d="M-2.3 -4.8L1.4 -3.3L-2.3 -2.2Z" />
    <g className="wing near">
      <path d="M-15.6 -3.2C-17.8 -10.2 -15.2 -16.4 -8.4 -20.4C-9.3 -13.6 -9.4 -7.8 -8.8 -2.8Z" />
      <path className="bar" d="M-14.6 -5.6C-15.4 -10.4 -13.8 -14.4 -10.4 -17.2" />
    </g>
  </g>;
}

/** Compact static magpie silhouette used inside the canvas footer legend. */
export function LegendPigeon() {
  return <svg className="flow-legend-pigeon" viewBox="-34 -21 40 28" aria-hidden="true">
    <circle r="2.6" cx="2" cy="-2" className="flow-pigeon-pkt" />
    <g transform="translate(-2 2)">
      <path className="wing far" d="M-14.5 -3.4C-16.5 -9.5 -14.2 -15 -8.6 -18.6C-9.4 -12.6 -9.6 -7.4 -9.2 -3.2Z" />
      <path className="tail" d="M-31.5 3.1L-18.6 -1.8L-17.4 1.2L-30.8 4.6Z" />
      <ellipse className="body" cx="-12.2" cy="-1.4" rx="7.6" ry="3.9" />
      <ellipse className="belly" cx="-12.8" cy="0.4" rx="4.3" ry="1.6" />
      <circle className="body" cx="-4.9" cy="-3.7" r="3.1" />
      <path className="body" d="M-2.3 -4.8L1.4 -3.3L-2.3 -2.2Z" />
      <path className="body" d="M-15.6 -3.2C-17.8 -10.2 -15.2 -16.4 -8.4 -20.4C-9.3 -13.6 -9.4 -7.8 -8.8 -2.8Z" />
    </g>
  </svg>;
}

export function ResearchFlowWires({ geometry, wires, focusId }: {
  geometry: FlowGeometry;
  wires: readonly PositionedFlowWire[];
  focusId?: string;
}) {
  const id = useId();
  return <svg className="flow-edges" width={geometry.width} height={geometry.height} aria-hidden="true">
    <defs>{["normal", "lit", "route", "supervise"].map(kind => <marker key={kind} id={`${id}-${kind}`} className={`flow-arrow-${kind}`}
      markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M0 0 8 4 0 8 2 4Z" />
    </marker>)}</defs>
    {wires.map(({ key, from, to, kind, active, pigeon, path }) => {
      const highlight = wireHighlight(from, to, focusId);
      const marker = kind === "route" ? "route"
        : kind === "supervise" ? "supervise"
          : (highlight === "lit" || active) ? "lit" : "normal";
      return <path
        key={key}
        className="flow-wire"
        data-flow-edge={kind}
        data-from={from}
        data-to={to}
        data-active={active ? "true" : undefined}
        data-pigeon={pigeon ? "true" : undefined}
        data-highlight={highlight}
        d={path}
        markerEnd={kind === "peer" ? undefined : `url(#${id}-${marker})`}
      />;
    })}
  </svg>;
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(REDUCED_MOTION_QUERY).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

function easeInOutQuad(progress: number) {
  return progress < 0.5 ? 2 * progress * progress : 1 - Math.pow(-2 * progress + 2, 2) / 2;
}

function edgeFade(progress: number) {
  if (progress < 0.12) return progress / 0.12;
  if (progress > 0.88) return (1 - progress) / 0.12;
  return 1;
}

function posePigeon(
  pathEl: SVGPathElement,
  groupEl: SVGGElement,
  flightEl: SVGGElement | null,
  pktEl: SVGCircleElement | null,
  totalLength: number,
  distance: number,
  reverse: boolean,
  opacity: number,
) {
  const pt = pathEl.getPointAtLength(distance);
  const before = pathEl.getPointAtLength(Math.max(0, distance - 3));
  const after = pathEl.getPointAtLength(Math.min(totalLength, distance + 3));
  const dir = reverse ? -1 : 1;
  let vx = (after.x - before.x) * dir;
  let vy = (after.y - before.y) * dir;
  if (Math.abs(vx) + Math.abs(vy) < 0.01) {
    vx = dir;
    vy = 0;
  }
  const flip = vx < 0;
  const aim = clamp((Math.atan2(vy, Math.abs(vx)) * 180) / Math.PI, -24, 24);
  groupEl.setAttribute("transform", `translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)}) scale(${flip ? -1 : 1} 1) rotate(${aim.toFixed(1)})`);
  if (flightEl) flightEl.style.opacity = opacity.toFixed(3);
  pktEl?.classList.toggle("back", reverse);
}

/** Upper SVG sky layer rendering active magpie carrier pigeons over cards. */
export function ResearchFlowSky({ geometry, wires, focusId, visible }: {
  geometry: FlowGeometry;
  wires: readonly PositionedFlowWire[];
  focusId?: string;
  visible: boolean;
}) {
  const pigeonWires = wires.filter(wire => wire.pigeon);
  const reducedMotion = useReducedMotion();
  const pathRefs = useRef(new Map<string, SVGPathElement>());
  const groupRefs = useRef(new Map<string, SVGGElement>());
  const originTimeRef = useRef<number | null>(null);
  const signature = pigeonWires.map(wire => `${wire.key}:${wire.path}`).join("|");

  useLayoutEffect(() => {
    if (!pigeonWires.length || !visible) return;
    const entries = pigeonWires.flatMap((wire, index) => {
      const pathEl = pathRefs.current.get(wire.key);
      const groupEl = groupRefs.current.get(wire.key);
      if (!pathEl || !groupEl || typeof pathEl.getTotalLength !== "function") return [];
      const totalLength = pathEl.getTotalLength();
      if (!totalLength) return [];
      const flightEl = groupEl.querySelector<SVGGElement>(".flow-pigeon-flight");
      const pktEl = groupEl.querySelector<SVGCircleElement>(".flow-pigeon-pkt");
      const legMs = clamp(totalLength * 6.5, 1650, 3400);
      const slotMs = legMs + PAUSE_MS;
      const cycleMs = slotMs * 2;
      const phaseMs = ((index * 0.37) % 1) * cycleMs;
      return [{ pathEl, groupEl, flightEl, pktEl, totalLength, legMs, slotMs, cycleMs, phaseMs }];
    });
    if (!entries.length) return;

    if (reducedMotion) {
      for (const entry of entries) {
        posePigeon(entry.pathEl, entry.groupEl, entry.flightEl, entry.pktEl, entry.totalLength, entry.totalLength * 0.5, false, 1);
      }
      return;
    }

    let rafId = 0;
    const renderFrame = (now: number) => {
      if (originTimeRef.current === null) originTimeRef.current = now;
      if (!document.hidden) {
        const elapsed = now - originTimeRef.current;
        for (const entry of entries) {
          const clock = (elapsed + entry.phaseMs) % entry.cycleMs;
          const reverse = clock >= entry.slotMs;
          const legClock = reverse ? clock - entry.slotMs : clock;
          if (legClock >= entry.legMs) {
            if (entry.flightEl) entry.flightEl.style.opacity = "0";
            continue;
          }
          const linear = legClock / entry.legMs;
          const eased = easeInOutQuad(linear);
          const distance = (reverse ? 1 - eased : eased) * entry.totalLength;
          posePigeon(entry.pathEl, entry.groupEl, entry.flightEl, entry.pktEl, entry.totalLength, distance, reverse, edgeFade(linear));
        }
      }
      rafId = window.requestAnimationFrame(renderFrame);
    };

    renderFrame(performance.now());
    return () => window.cancelAnimationFrame(rafId);
  }, [signature, visible, reducedMotion]);

  if (!pigeonWires.length) return null;

  return <svg className="flow-sky" data-testid="research-flow-sky" width={geometry.width} height={geometry.height} aria-hidden="true">
    <defs>
      {pigeonWires.map(wire => <path
        key={wire.key}
        d={wire.path}
        ref={node => {
          if (node) pathRefs.current.set(wire.key, node);
          else pathRefs.current.delete(wire.key);
        }}
      />)}
    </defs>
    {pigeonWires.map(wire => <g
      key={wire.key}
      className={reducedMotion ? "flow-pigeon calm" : "flow-pigeon"}
      data-flow-pigeon={wire.kind}
      data-from={wire.from}
      data-to={wire.to}
      data-highlight={wireHighlight(wire.from, wire.to, focusId)}
      ref={node => {
        if (node) groupRefs.current.set(wire.key, node);
        else groupRefs.current.delete(wire.key);
      }}
    >
      <g className="flow-pigeon-flight">
        <circle r="3.4" className="flow-pigeon-pkt" />
        <CarrierPigeonGeometry />
      </g>
    </g>)}
  </svg>;
}
