import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { flowStatusKey, type FlowHighlight } from "./ResearchFlowCards.js";
import { buildFlowWires, LegendPigeon, ResearchFlowSky, ResearchFlowWires } from "./ResearchFlowWires.js";
import type { FlowAgent, FlowEdge } from "./research-flow-graph.js";
import { CARD_HEIGHT, CARD_WIDTH, clamp, layoutFlow, type FlowGeometry, type FlowLayoutInput, type FlowLayoutMode, type Point, type Rect, type Size } from "./research-flow-layout.js";

interface Camera extends Point { zoom: number; animate?: boolean }
const defaultCamera: Camera = { x: 12, y: 12, zoom: 1 };
const mapWidth = 157, mapHeight = 86;
const moves: Record<string, Point> = { ArrowLeft: { x: 45, y: 0 }, ArrowRight: { x: -45, y: 0 }, ArrowUp: { x: 0, y: 45 }, ArrowDown: { x: 0, y: -45 } };
const rectStyle = ({ x, y, width, height }: Rect) => ({ left: x, top: y, width, height });
type RenderAgent = (agent: FlowAgent, point: Point, highlight: FlowHighlight) => ReactNode;
export interface FlowFocusRequest { id: string }

function zoomAt(camera: Camera, zoom: number, x: number, y: number): Camera {
  const target = clamp(zoom, 0.1, 2);
  const ratio = target / camera.zoom;
  return { zoom: target, x: x - (x - camera.x) * ratio, y: y - (y - camera.y) * ratio };
}

function fitCamera(geometry: FlowGeometry, view: Size, map: Point, animate: boolean): Camera {
  const fitWithin = (width: number, height: number) => {
    const zoom = clamp(Math.min((width - 30) / geometry.width, (height - 36) / geometry.height), 0.1, 1);
    return { zoom, x: (width - geometry.width * zoom) / 2, y: (height - geometry.height * zoom) / 2, animate };
  };
  const fit = fitWithin(view.width, view.height);
  if (map.x <= 0 || map.y <= 0 || ![...geometry.positions.values()].some(({ x, y }) =>
    fit.x + (x + CARD_WIDTH) * fit.zoom > map.x && fit.y + (y + CARD_HEIGHT) * fit.zoom > map.y)) return fit;
  const left = fitWithin(map.x + 12, view.height);
  const above = fitWithin(view.width, map.y + 15);
  return left.zoom >= above.zoom ? left : above;
}

const FlowWorld = memo(function FlowWorld({ geometry, mode, router, supervisors, wires, focusId, visible, renderAgent }: {
  geometry: FlowGeometry; mode: FlowLayoutMode; router: FlowAgent; supervisors: readonly FlowAgent[]; wires: FlowEdge[]; focusId?: string; visible: boolean; renderAgent: RenderAgent;
}) {
  const focused = focusId && geometry.positions.has(focusId) ? focusId : undefined;
  const related = new Set([focused]);
  for (const { from, to } of wires) {
    if (from === focused || to === focused) { related.add(from); related.add(to); }
  }
  const positionedWires = useMemo(() => buildFlowWires(geometry, wires, mode), [geometry, wires, mode]);
  const highlight = (agent: FlowAgent): FlowHighlight => agent.id === focused ? "lit" : focused && !related.has(agent.id) ? "dim" : undefined;
  return <>
    <ResearchFlowWires geometry={geometry} wires={positionedWires} focusId={focused} />
    <div className="flow-routing-zone" data-flow-routing-zone style={rectStyle(geometry.routing)}>
      <span className="flow-routing-label">{supervisors.length ? "全局路由 · 主线监督" : "全局路由"}</span>
      {renderAgent(router, geometry.positions.get(router.id)!, highlight(router))}
      {supervisors.map(supervisor => renderAgent(supervisor, geometry.positions.get(supervisor.id)!, highlight(supervisor)))}
    </div>
    {geometry.frames.map(frame => {
      const { partition, bands, positions, agents } = frame;
      return <section key={partition.id} data-plan-frame={partition.id} className="flow-plan-frame" aria-label={partition.wave?.code ?? partition.title} style={rectStyle(frame)}>
        <h3 className="flow-frame-heading">
          {partition.wave && <span className="flow-plan-code">{partition.wave.code}</span>}
          <span className="flow-ellipsis">{partition.title}</span>
          {partition.tenure?.status === "historical" && <small>历史批次 {partition.tenure.ordinal}</small>}
        </h3>
        {bands.map((band, index) => <div className="flow-band" data-band={band.kind} key={index} style={rectStyle(band)}>
          {band.layer !== undefined
            ? <div className="flow-stage-heading"><b>S{band.layer}</b><span>{band.layer === 0 ? "调度" : `第 ${band.layer} 步`}</span><small>{band.count}</small></div>
            : <div className="flow-lane-label" title={band.label}>{band.label}</div>}
        </div>)}
        {agents.map(agent => renderAgent(agent, positions.get(agent.id)!, highlight(agent)))}
      </section>;
    })}
    <ResearchFlowSky geometry={geometry} wires={positionedWires} focusId={focused} visible={visible} />
  </>;
});

export function ResearchFlowCanvas({ inputs, mode, router, supervisors = [], edges, focusId, focusRequest, visible, renderAgent }: {
  inputs: FlowLayoutInput[]; mode: FlowLayoutMode; router: FlowAgent; supervisors?: readonly FlowAgent[]; edges: FlowEdge[]; focusId?: string; focusRequest?: FlowFocusRequest;
  visible: boolean; renderAgent: RenderAgent;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const minimap = useRef<HTMLDivElement>(null);
  const drag = useRef<(Point & { pointer: number }) | null>(null);
  const autoFit = useRef(true);
  const handledFocus = useRef<FlowFocusRequest | undefined>(undefined);
  const [view, setView] = useState<Size>({ width: 0, height: 0 });
  const [camera, setCamera] = useState(defaultCamera);
  const [dragging, setDragging] = useState(false);
  const scope = JSON.stringify(inputs.map(({ partition }) => partition.id));
  const supervisorIds = useMemo(() => supervisors.map(agent => agent.id), [supervisors]);
  const geometry = useMemo(() => layoutFlow(mode, inputs, router.id, view, supervisorIds), [mode, inputs, router.id, view, supervisorIds]);
  const wires = useMemo(() => edges.filter(edge => geometry.positions.has(edge.from) && geometry.positions.has(edge.to)), [edges, geometry]);
  const scale = Math.min((mapWidth - 8) / geometry.width, (mapHeight - 8) / geometry.height);
  const ox = (mapWidth - geometry.width * scale) / 2, oy = (mapHeight - geometry.height * scale) / 2;

  function fit(animate: boolean) {
    if (!view.width || !view.height) return;
    const map = minimap.current?.getBoundingClientRect(), canvas = viewport.current?.getBoundingClientRect();
    setCamera(fitCamera(geometry, view, { x: map && canvas ? map.left - canvas.left - 5 : 0, y: map && canvas ? map.top - canvas.top - 5 : 0 }, animate));
  }

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !visible) return;
    const measure = () => {
      const bounds = node.getBoundingClientRect();
      const width = node.clientWidth || bounds.width, height = node.clientHeight || bounds.height;
      if (width && height) setView(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    window.addEventListener("resize", measure);
    measure();
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [visible]);

  useLayoutEffect(() => { autoFit.current = true; }, [mode, scope]);
  useLayoutEffect(() => {
    if (visible && autoFit.current) fit(false);
  }, [geometry, view, visible]);

  useLayoutEffect(() => {
    if (!visible || !focusRequest || handledFocus.current === focusRequest || !view.width) return;
    const point = geometry.positions.get(focusRequest.id);
    if (!point) return;
    handledFocus.current = focusRequest;
    autoFit.current = false;
    setCamera(previous => {
      const zoom = Math.max(previous.zoom, clamp((view.width - 24) / CARD_WIDTH, 0.1, 1));
      return { zoom, x: view.width / 2 - (point.x + CARD_WIDTH / 2) * zoom, y: view.height / 2 - (point.y + CARD_HEIGHT / 2) * zoom, animate: true };
    });
    const card = [...(viewport.current?.querySelectorAll<HTMLElement>("[data-flow-node]") ?? [])]
      .find(element => element.dataset.flowNode === focusRequest.id);
    card?.querySelector<HTMLButtonElement>(".flow-card-title")?.focus({ preventScroll: true });
  }, [focusRequest, geometry, view, visible]);

  useEffect(() => {
    const node = viewport.current;
    if (!node || !visible) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const bounds = node.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1);
      const ratio = Math.exp(-clamp(delta, -230, 230) * (event.ctrlKey ? 0.008 : 0.0017));
      autoFit.current = false;
      setCamera(previous => zoomAt(previous, previous.zoom * ratio, event.clientX - bounds.left, event.clientY - bounds.top));
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [visible]);

  function moveFromMap(event: PointerEvent<SVGSVGElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const x = ((event.clientX - bounds.left) * mapWidth / bounds.width - ox) / scale;
    const y = ((event.clientY - bounds.top) * mapHeight / bounds.height - oy) / scale;
    autoFit.current = false;
    setCamera(({ zoom }) => ({ zoom, x: view.width / 2 - clamp(x, 0, geometry.width) * zoom, y: view.height / 2 - clamp(y, 0, geometry.height) * zoom }));
  }

  function zoomFromCenter(next: (zoom: number) => number) {
    autoFit.current = false;
    setCamera(previous => zoomAt(previous, next(previous.zoom), view.width / 2, view.height / 2));
  }

  function finishDrag() {
    drag.current = null;
    setDragging(false);
  }

  function fitAll() {
    autoFit.current = true;
    fit(true);
  }

  const mapAgents = useMemo(() => [router, ...supervisors, ...inputs.flatMap(input => input.agents)], [inputs, router, supervisors]);
  const percent = `${Math.round(camera.zoom * 100)}%`;
  return <>
    <div className="flow-canvas">
      <div ref={viewport} className="flow-viewport" data-testid="research-flow-viewport" data-dragging={dragging || undefined}
        tabIndex={0} aria-label="拖动画布，滚轮缩放"
        onPointerDown={event => {
          if (event.button !== 0 || (event.target as Element).closest(".flow-card")) return;
          autoFit.current = false;
          drag.current = { x: event.clientX - camera.x, y: event.clientY - camera.y, pointer: event.pointerId };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start?.pointer !== event.pointerId || !start) return;
          const x = event.clientX - start.x, y = event.clientY - start.y;
          setCamera(previous => ({ x, y, zoom: previous.zoom }));
        }}
        onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
        onKeyDown={event => {
          const move = moves[event.key];
          if (event.target !== event.currentTarget || !move) return;
          event.preventDefault();
          autoFit.current = false;
          setCamera(previous => ({ x: previous.x + move.x, y: previous.y + move.y, zoom: previous.zoom }));
        }}>
        <div className="flow-world" data-animate={camera.animate || undefined}
          style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`, width: geometry.width, height: geometry.height }}>
          <FlowWorld geometry={geometry} mode={mode} router={router} supervisors={supervisors} wires={wires} focusId={focusId} visible={visible} renderAgent={renderAgent} />
        </div>
      </div>
      <div ref={minimap} className="flow-minimap-panel">
        <div className="flow-minimap-label"><span>缩略图</span><span>{percent}</span></div>
        <svg className="flow-minimap" viewBox={`0 0 ${mapWidth} ${mapHeight}`} role="button" tabIndex={0} aria-label="缩略图"
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            moveFromMap(event);
          }}
          onPointerMove={event => { if (event.currentTarget.hasPointerCapture?.(event.pointerId)) moveFromMap(event); }}
          onKeyDown={event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            fitAll();
          }}>
          <rect x={ox} y={oy} width={geometry.width * scale} height={geometry.height * scale} rx="2" className="flow-map-background" />
          {mapAgents.map(agent => {
            const point = geometry.positions.get(agent.id)!;
            return <rect key={agent.id} x={ox + point.x * scale} y={oy + point.y * scale}
              width={CARD_WIDTH * scale} height={CARD_HEIGHT * scale} rx="1.2" className="flow-map-agent"
              data-kind={agent.kind} data-status={flowStatusKey[agent.tone]} />;
          })}
          <rect className="flow-map-camera" x={ox - camera.x / camera.zoom * scale} y={oy - camera.y / camera.zoom * scale}
            width={view.width / camera.zoom * scale} height={view.height / camera.zoom * scale} rx="2" />
        </svg>
      </div>
    </div>
    <footer className="flow-canvas-footer">
      <div className="flow-legend" aria-label="连线图例">
        <span><i />因果依赖</span><span><i data-kind="branch" />派发分支</span><span><i data-kind="plan-live" />运行中 Plan</span><span><i data-kind="route" />旁观路由</span>
        {supervisors.length > 0 && <span><i data-kind="supervise" />主线监督</span>}
        <span><i data-kind="peer" /><LegendPigeon />Agent 通信</span>
      </div>
      <div className="flow-zoom" role="group" aria-label="画布缩放">
        <button type="button" className="flow-button" aria-label="缩小" onClick={() => zoomFromCenter(zoom => zoom / 1.2)}>−</button>
        <button type="button" className="flow-button" aria-label="还原为 100%" onClick={() => zoomFromCenter(() => 1)}>{percent}</button>
        <button type="button" className="flow-button" aria-label="放大" onClick={() => zoomFromCenter(zoom => zoom * 1.2)}>+</button>
        <button type="button" className="flow-button" aria-label="适配全图" onClick={fitAll}>Fit</button>
      </div>
    </footer>
  </>;
}
