import { useId } from "react";
import type { FlowEdge } from "./research-flow-graph.js";
import { flowEdgePath, type FlowGeometry, type FlowLayoutMode } from "./research-flow-layout.js";

export function ResearchFlowWires({ geometry, edges, mode, focusId, replay }: {
  geometry: FlowGeometry; edges: FlowEdge[]; mode: FlowLayoutMode; focusId?: string; replay: boolean;
}) {
  const id = useId();
  const wires = edges.map((edge, index) => ({
    ...edge,
    path: flowEdgePath(edge, geometry.positions.get(edge.from)!, geometry.positions.get(edge.to)!, index, mode,
      edge.kind === "route" ? geometry.routeGutters.get(edge.to) : undefined),
    key: JSON.stringify([edge.kind, edge.from, edge.to]),
  }));
  return <svg className="flow-edges" width={geometry.width} height={geometry.height} aria-hidden="true">
    <defs>{["normal", "lit", "route"].map(kind => <marker key={kind} id={`${id}-${kind}`} className={`flow-arrow-${kind}`}
      markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M0 0 8 4 0 8 2 4Z" />
    </marker>)}</defs>
    {wires.map(({ key, from, to, kind, path }) => {
      const lit = focusId === from || focusId === to;
      const marker = kind === "route" ? "route" : lit ? "lit" : "normal";
      return <path key={key} className="flow-wire" data-flow-edge={kind} data-from={from} data-to={to}
        data-highlight={lit ? "lit" : focusId ? "dim" : undefined}
        d={path} markerEnd={kind === "peer" ? undefined : `url(#${id}-${marker})`} />;
    })}
    {replay && <g data-testid="research-flow-replay" className="flow-particles">
      {wires.map(({ key, kind, path }, index) => {
        const begin = `${(index % 5) * 0.12}s`;
        return <circle key={key} r={kind === "branch" ? 1.8 : 2.35} visibility="hidden" data-kind={kind}>
          <set attributeName="visibility" to="visible" begin={begin} dur="1.7s" />
          <animateMotion path={path} begin={begin} dur="1.7s" />
        </circle>;
      })}
    </g>}
  </svg>;
}
