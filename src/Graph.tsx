import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Background, Controls, Handle, MarkerType, NodeResizer, Position, ReactFlow,
  applyNodeChanges, useReactFlow, useStore, ReactFlowProvider, type Node, type NodeProps,
} from "@xyflow/react";
import { ArrowDownRight, ArrowRight, CircleCheck, Component, Diamond, FileCode2, Flag, FolderTree,
  HelpCircle, Layers, Package, RotateCcw, Search, SquareFunction } from "lucide-react";
import type { Connection, Flow, Step } from "../shared.js";
import { colors } from "./combined.js";
import { isModified, visibleLabel, type Draft } from "./draft.js";
import { diagramKind, horizontal, layout, needsFocusView, size, type Layout, type Placement } from "./graphLayout.js";
import "./changes.css";
import "./graph.css";

export { needsFocusView };

const symbols = { entry: Flag, decision: Diamond, action: SquareFunction, result: CircleCheck, unknown: HelpCircle };
type Box = Node<{
  step: Step; title: string; change: Step["change"]; focus?: number; open?: () => void;
  diagram?: string; sideways: boolean;
}, "step">;
function route({ paths }: (Step | Connection) & { paths?: number[] }, focus?: number) {
  if (!paths) return;
  const active = focus !== undefined && paths.includes(focus);
  const muted = focus !== undefined && !active;
  const color = active ? colors[focus] : paths.length === 1 ? colors[paths[0]] : "#526677";
  const numbers = paths.map(i => i + 1).join(", ");
  const label = paths.length === 1 ? `Path ${numbers}` : `Shared by paths ${numbers}`;
  return { paths, active, muted, color, label };
}

// Paint inside the card so the source-change border and selection ring stay visible.
function cardStyle(path: ReturnType<typeof route>, selected: boolean) {
  if (!path) return;
  const stops = path.paths.flatMap((i, n, all) => [
    `${colors[i]} ${100 * n / all.length}%`, `${colors[i]} ${100 * (n + 1) / all.length}%`,
  ]);
  return {
    opacity: path.muted && !selected ? .5 : 1,
    backgroundImage: `linear-gradient(${stops.join(", ")})`,
    backgroundSize: `${path.active ? 7 : 5}px 100%`, backgroundRepeat: "no-repeat",
    backgroundColor: path.active && path.paths.length === 1 ? `color-mix(in srgb, ${path.color} 7%, white)` : undefined,
  };
}

function PathBadge({ path }: { path: ReturnType<typeof route> }) {
  if (!path) return null;
  return <span title={path.label} aria-label={path.label} style={{ color: path.color, fontWeight: 700 }}>
    {path.paths.length === 1 ? path.label : `Shared ×${path.paths.length}`}
  </span>;
}
const badges = { added: "Added", modified: "Modified" };
export type Selection = { type: "node"; id: string; frame?: boolean } | { type: "edge"; id: string; center?: string };

const openHint = "Double-click or press Enter to open";
function OpenButton({ label, open }: { label: string; open: () => void }) {
  return <button type="button" className="graph-open nodrag nopan" title={openHint} aria-label={`Open ${label}`}
    onClick={e => { e.stopPropagation(); open(); }} onDoubleClick={e => e.stopPropagation()}
    onKeyDown={e => e.stopPropagation()}>
    Open<ArrowDownRight size={14}/>
  </button>;
}

function opens(step: Step, flow: Flow) {
  return !!(step.opens || step.section || route(step) || flow.id.startsWith("story:"));
}

function enter(e: KeyboardEvent, open: () => void) {
  if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
  e.preventDefault();
  if (!e.repeat) open();
}

function role(step: Step, diagram?: string) {
  if (!diagram) return { Icon: symbols[step.kind], type: step.handoff ? "Handoff"
    : step.kind === "decision" ? "Condition" : step.kind };
  if (diagram === "build") {
    if (step.id.startsWith("build:command:")) return { Icon: FileCode2, type: step.kind === "decision" ? "Condition" : "Declaration" };
    if (step.kind === "entry") return { Icon: FileCode2, type: "Build file" };
    if (step.kind === "unknown") return { Icon: HelpCircle, type: "Unverified" };
    return { Icon: Package, type: step.opens ? "Declared target" : "Target / package" };
  }
  if (diagram === "cmake-api") {
    const type = step.kind === "result" ? "Artifact" : step.kind === "unknown" ? "Linked library"
      : step.id.includes(":file:") ? "Source" : "Configured target";
    return { Icon: Package, type };
  }
  if (diagram === "directory") return { Icon: FolderTree, type: step.section ? "Section" : "Directory" };
  const type = step.handoff ? "Handoff"
    : step.id.startsWith("manifest:") ? "CMake project" : step.id.startsWith("part:") ? "Source files"
    : step.opens?.startsWith("projects:") ? "Subproject" : step.opens?.startsWith("class:") ? "Class"
    : step.opens?.startsWith("component:") ? "Component" : step.opens?.startsWith("logic:") ? "Function"
    : step.kind === "decision" ? "Condition" : step.kind;
  return { Icon: type === "Class" ? Layers : type === "Function" ? SquareFunction : Component, type };
}

function Block({ data, selected }: NodeProps<Box>) {
  const { step, title, change, diagram, sideways } = data;
  const path = route(step, data.focus);
  const handoff = step.handoff && `${step.handoff.from} ${step.handoff.relation === "shared source" ? "↔" : "→"} ${step.handoff.to}`;
  const { Icon, type } = role(step, diagram);
  return <div data-change={change} data-diagram={diagram} style={cardStyle(path, selected)}
    className={`block ${step.kind}`}>
    <NodeResizer isVisible={selected} minWidth={170} minHeight={86} color="#008669" />
    <Handle type="target" position={sideways ? Position.Left : Position.Top}/>
    <div className="block-meta">
      <Icon size={14}/>{type}<PathBadge path={path}/>
      {change && <span className="changed">{badges[change]}</span>}
    </div>
    <div className="block-title" title={title}>{title}
      {handoff && <span className="handoff-route" title={handoff}>{handoff}</span>}
    </div>
    <div className="graph-foot">
      <small title={step.source.file}>{step.id.startsWith("part:") ? "Source components"
        : step.source.file ? `${step.source.file.split("/").pop()} : ${step.source.line}` : "Collection"}</small>
      {data.open && <OpenButton label={title} open={data.open}/>}
    </div>
    <Handle type="source" position={sideways ? Position.Right : Position.Bottom} />
  </div>;
}
const nodeTypes = { step: Block };
const fitOptions = { padding: 0.13, maxZoom: 1.08 };

function restored(flow: Flow, key: string): Layout {
  const base = layout(flow);
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(saved)) return base;
    for (const entry of saved) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [id, p] = entry;
      if (!base.has(id) || !p || typeof p !== "object") continue;
      const { x, y, width, height } = p;
      if ([x, y, width, height].every(Number.isFinite) && Math.abs(x) <= 1e6 && Math.abs(y) <= 1e6
        && width >= 170 && width <= 1e4 && height >= 86 && height <= 1e4) {
        base.set(id, { x, y, width, height });
      }
    }
  } catch { /* Layout is optional in private browsing. */ }
  return base;
}

// Keep deleted positions available for undo, but only use visible boxes to place new steps.
function withNewSteps(current: Layout, steps: Step[]): Layout {
  const added = steps.filter(step => !current.has(step.id));
  if (!added.length) return current;
  const next = new Map(current);
  let rightmost: Placement | undefined;
  for (const step of steps) {
    const p = current.get(step.id);
    if (p && (!rightmost || p.x + p.width > rightmost.x + rightmost.width)) rightmost = p;
  }
  for (const step of added) {
    const x: number = rightmost ? rightmost.x + rightmost.width + 48 : 0;
    rightmost = { x, y: rightmost?.y ?? 0, ...size(step) };
    next.set(step.id, rightmost);
  }
  return next;
}

type Props = {
  flow: Flow & { focus?: number }; project: string; draft: Draft; selection?: Selection; readOnly: boolean;
  select: (item?: Selection) => void; open: (step: Step) => void;
  remove: (item: Selection) => void;
  title: (step: Step) => string;
};

function ClassDiagram({ flow, title, selection, select, open, remove, readOnly, draft }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const diagram = flow.classDiagram!;
  const members = new Map(diagram.members.map(m => [m.id, m]));
  const names = new Map(flow.steps.map(step => {
    const label = title(step);
    const owner = step.scope?.containers.join(".");
    const external = owner && !members.has(step.id) && !label.includes(".") && !label.includes("::");
    return [step.id, members.get(step.id)?.signature ?? (external ? `${owner}.${label}` : label)];
  }));
  const values = flow.steps.filter(s => members.get(s.id)?.kind === "value");
  const attributes = flow.steps.filter(s => members.get(s.id)?.kind === "attribute");
  const methods = flow.steps.filter(s => members.get(s.id)?.kind === "method");
  const references = flow.steps.filter(s => !members.has(s.id));
  const destination = selection?.type === "node" && selection.frame ? selection : undefined;
  useLayoutEffect(() => {
    if (destination) root.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [destination]);
  function row(step: Step) {
    const name = names.get(step.id)!;
    const change = step.change;
    const canOpen = opens(step, flow);
    const active = selection?.type === "node" && selection.id === step.id;
    const site = `${step.source.file}:${step.source.line}`;
    return <div key={step.id} className="uml-row" data-change={change}>
      <button type="button" aria-pressed={active} title={canOpen ? `${site} · ${openHint}` : site}
        onClick={() => select({ type: "node", id: step.id })}
        onDoubleClick={() => canOpen && open(step)} onKeyDown={e => canOpen && enter(e, () => open(step))}>
        <code>{name}</code>
        {change && <span className="change-tag" data-change={change}>{badges[change]}</span>}
        <small>L{step.source.line}</small>
      </button>
      {canOpen && <OpenButton label={name} open={() => open(step)}/>}
    </div>;
  }
  function compartment(label: string, steps: Step[]) {
    return <div className="uml-compartment">
      <h3>{label} <span>{steps.length}</span></h3>
      {steps.length ? steps.map(row) : <small>None indexed</small>}
    </div>;
  }
  return <div className="class-canvas" ref={root}
    onClick={e => { if (e.target === e.currentTarget) select(); }}
    onKeyDown={e => {
      if (readOnly || !selection || !(e.target instanceof Element) || !e.target.matches('[aria-pressed="true"]')
        || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing || e.defaultPrevented) return;
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); remove(selection); }
    }}>
    <div className="uml-class">
      <div className="uml-name">
        <span>«{diagram.kind}»</span>
        <strong>{diagram.name}</strong>
        {flow.scope && <small>{flow.scope.module}</small>}
      </div>
      {!!values.length && compartment("Values", values)}
      {(!values.length || !!attributes.length) && compartment("Attributes", attributes)}
      {(!values.length || !!methods.length) && compartment("Methods", methods)}
    </div>
    {!!references.length && <div className="uml-adjacent">{compartment("External references", references)}</div>}
    {!!flow.edges.length && <div className="uml-adjacent uml-compartment">
      <h3>Relationships <span>{flow.edges.length}</span></h3>
      {flow.edges.map(edge => {
        const external = !members.has(edge.from) || !members.has(edge.to);
        return <button type="button" key={edge.id} className="uml-link" data-external={external}
          aria-pressed={selection?.type === "edge" && selection.id === edge.id}
          onClick={() => select({ type: "edge", id: edge.id })}>
          <code>{names.get(edge.from)}</code>
          <span>{visibleLabel(edge, draft)}<ArrowRight size={14}/></span>
          <code>{names.get(edge.to)}</code>
          <small>{external ? "External" : "Internal"}</small>
        </button>;
      })}
    </div>}
  </div>;
}

function Surface({ flow, project, draft, selection, select, open, title, remove, readOnly }: Props) {
  const diagram = diagramKind(flow);
  const sideways = useMemo(() => horizontal(flow), [flow]);
  const story = flow.id.startsWith("story:");
  const key = story ? undefined : `decodegraph:layout:1:${project}:${flow.id}:${flow.name}`;
  const [stored, setStored] = useState(() => key ? restored(flow, key) : layout(flow));
  const positions = useMemo(() => withNewSteps(stored, flow.steps), [stored, flow.steps]);
  const previousSteps = useRef(flow.steps);
  const { setViewport, viewportInitialized } = useReactFlow();
  const width = useStore(state => state.width);
  const height = useStore(state => state.height);
  // Fit the whole answer or unfocused canvas, even on narrow screens.
  const overview = story || (flow.id.startsWith("combined:") && flow.focus === undefined);
  const frame = useCallback((layout: Layout, steps: Step[], selected?: Selection) => {
    if (!width || !height || !steps.length) return;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const step of steps) {
      const box = layout.get(step.id)!;
      left = Math.min(left, box.x);
      top = Math.min(top, box.y);
      right = Math.max(right, box.x + box.width);
      bottom = Math.max(bottom, box.y + box.height);
    }
    const zoom = Math.max(overview ? .05 : .92, Math.min(fitOptions.maxZoom, (width - 56) / (right - left), (height - 110) / (bottom - top)));
    const anchor = (selected?.type === "node" ? layout.get(selected.id) : undefined) ?? layout.get(steps[0].id)!;
    const x = width / 2 - (!overview && right - left > (width - 56) / zoom
      ? anchor.x + anchor.width / 2 : (left + right) / 2) * zoom;
    const y = overview || (bottom - top) * zoom <= height - 110 ? (height - (bottom + top) * zoom) / 2
      : Math.min(64 - top * zoom, height / 2 - (anchor.y + anchor.height / 2) * zoom);
    void setViewport({ x, y, zoom });
  }, [width, height, overview, setViewport]);
  const frameCurrent = useEffectEvent(() => {
    const focused = flow.focus === undefined ? [] : flow.steps.filter(step => route(step, flow.focus)?.active);
    if (focused.length) frame(positions, focused);
    else frame(positions, flow.steps, selection);
  });
  // Explorer navigation can target a different option in the same diagram.
  // Ordinary canvas clicks must not move the viewport.
  const destination = selection?.type === "node" && selection.frame ? selection : undefined;
  useLayoutEffect(() => {
    if (destination && viewportInitialized) frameCurrent();
  }, [destination, viewportInitialized]);
  // Opening Details on the first click resizes the pane. Don't move a
  // selected node out from under the pointer before the double-click.
  const fitUnselected = useEffectEvent(() => {
    if (!selection || destination) frameCurrent();
  });
  useLayoutEffect(() => {
    if (viewportInitialized) fitUnselected();
  }, [viewportInitialized, width, height, flow.focus]);
  const save = useCallback((next: Layout) => {
    setStored(next);
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(flow.steps.map(({ id }) => [id, next.get(id)]))); }
    catch { /* In-memory layout still works. */ }
  }, [key, flow.steps]);
  useEffect(() => {
    if (flow.steps === previousSteps.current) return;
    const before = new Set(previousSteps.current.map(step => step.id));
    previousSteps.current = flow.steps;
    // Undo, redo and reset can bring deleted steps back into view.
    if (flow.steps.some(step => !before.has(step.id))) {
      save(positions);
      frameCurrent();
    }
  }, [flow.steps, positions, save]);
  function pick(target: Element, item: Selection) {
    if (target instanceof HTMLElement || target instanceof SVGElement) target.focus({ preventScroll: true });
    select(item);
  }
  const nodes = useMemo<Box[]>(() => flow.steps.map(step => {
    const { x, y, width, height } = positions.get(step.id)!;
    const label = title(step);
    const path = route(step, flow.focus);
    const canOpen = opens(step, flow);
    return {
      id: step.id, type: "step", position: { x, y }, width, height, measured: { width, height },
      selected: selection?.type === "node" && step.id === selection.id,
      ariaLabel: `${label}${path ? ` · ${path.label}` : ""}${canOpen ? ` · ${openHint}` : ""}`,
      data: { step, title: label, change: step.change, focus: flow.focus, diagram, sideways,
        open: canOpen ? () => open(step) : undefined },
    };
  }), [positions, flow, selection, title, diagram, sideways, open]);
  const edges = useMemo(() => flow.edges.map(edge => {
    const modified = flow.kind === "logic" && isModified(edge, draft);
    const selected = selection?.type === "edge" && edge.id === selection.id;
    const label = visibleLabel(edge, draft) || (diagram === "directory" ? "contains"
      : flow.id.startsWith("build:file:") ? "declaration order" : "");
    const contains = edge.kind === "contains" || ["contains", "section", "declared target", "includes source"].includes(label);
    const inferred = /^(inferred\b)|\(unverified\)/i.test(label);
    const dependency = diagram && flow.kind !== "logic";
    const path = route(edge, flow.focus);
    const color = path?.color ?? (modified || inferred ? "#a65705" : selected ? "#00765f" : !dependency ? "#8d9da5"
      : contains ? "#778b99" : edge.kind === "call" || label === "calls" ? "#365db0"
      : diagram === "cmake-api" ? "#7043ab" : "#00765f");
    const muted = path?.muted && !selected;
    const strokeWidth = path ? (selected ? 4 : path.active ? 3 : 2) : selected ? 3.6 : modified || (dependency && !contains) ? 2.4 : 1.6;
    return {
      id: edge.id, source: edge.from, target: edge.to, selected,
      label: modified ? `${label} · Modified` : label, type: dependency ? "default" : "smoothstep",
      ariaLabel: `${label || "Connection"}${path ? ` · ${path.label}` : ""}`, interactionWidth: 24,
      zIndex: selected || path?.active ? 1 : undefined,
      style: { stroke: color, strokeWidth, opacity: muted ? .25 : 1,
        strokeDasharray: inferred ? "3 4" : dependency && contains ? "6 4" : undefined },
      markerEnd: { type: dependency && contains ? MarkerType.Arrow : MarkerType.ArrowClosed, color },
      labelStyle: { fill: path || modified || selected || (dependency && !contains) ? color : "#425664", fontWeight: 600, opacity: muted ? .5 : 1 },
      labelBgStyle: { fill: modified ? "#fff1d5" : "#fff", stroke: color, strokeOpacity: 0.45 },
      labelBgBorderRadius: 6,
    };
  }), [flow, selection, draft, diagram]);
  return <ReactFlow<Box> nodes={nodes} edges={edges} nodeTypes={nodeTypes}
    minZoom={.05} maxZoom={2}
    edgesReconnectable={false} nodesConnectable={false} deleteKeyCode={null} zoomOnDoubleClick={false}
    onKeyDown={e => {
      if (e.key === "Enter" && e.target instanceof Element && e.target.matches(".react-flow__node")) {
        const id = e.target.getAttribute("data-id");
        const step = flow.steps.find(step => step.id === id);
        if (step && opens(step, flow)) return enter(e, () => open(step));
      }
      if (readOnly || (e.key !== "Delete" && e.key !== "Backspace") || e.defaultPrevented || e.repeat
        || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (!(target instanceof Element) || target !== document.activeElement
        || !target.matches(".react-flow__node, .react-flow__edge") || document.querySelector("dialog[open]")) return;
      const id = target.getAttribute("data-id");
      if (!id) return;
      e.preventDefault();
      remove({ type: target.classList.contains("react-flow__node") ? "node" : "edge", id });
    }}
    onNodeClick={(e, node) => pick(e.currentTarget, { type: "node", id: node.id })}
    onNodeDoubleClick={(_, node) => node.data.open?.()}
    onEdgeClick={(e, edge) => pick(e.currentTarget, { type: "edge", id: edge.id })}
    onEdgesChange={changes => {
      for (const c of changes) if (c.type === "select" && c.selected) select({ type: "edge", id: c.id });
    }}
    onPaneClick={() => select()}
    onNodesChange={changes => {
      for (const c of changes) if (c.type === "select" && c.selected) select({ type: "node", id: c.id });
      const geometry = changes.filter(c => c.type === "position" || (c.type === "dimensions" && c.resizing !== undefined));
      if (!geometry.length) return;
      const next = applyNodeChanges<Box>(geometry, nodes);
      const places = new Map(positions);
      for (const n of next) places.set(n.id, { ...n.position, width: n.width!, height: n.height! });
      if (geometry.some(c => (c.type === "position" && c.dragging === false)
        || (c.type === "dimensions" && c.resizing === false))) save(places);
      else setStored(places);
    }}>
    <Background gap={19} size={1.05} color="#cdd8db"/>
    <Controls showInteractive={false} orientation="horizontal" fitViewOptions={fitOptions}/>
    <button className="reset" disabled={!nodes.length} onClick={() => {
      const next = new Map([...positions, ...layout(flow)]);
      save(next);
      frame(next, flow.steps, selection);
    }}><RotateCcw size={14}/> Auto layout</button>
  </ReactFlow>;
}

const pageSize = 16;
function Pager({ start, total, move }: { start: number; total: number; move: (start: number) => void }) {
  if (total <= pageSize) return null;
  return <div className="pager">
    <button disabled={!start} onClick={() => move(start - pageSize)}>Previous</button>
    <small>{start + 1}–{Math.min(start + pageSize, total)} of {total}</small>
    <button disabled={start + pageSize >= total} onClick={() => move(start + pageSize)}>Next</button>
  </div>;
}

// Large graphs bypass both Dagre and persisted layout. Page high-degree nodes too.
// Overviews list every entry instead of one step's connections.
function FocusView({ flow, selection, select, open, title, draft }: Props) {
  const listed = flow.id.startsWith("overview:");
  const [query, setQuery] = useState("");
  const [start, setStart] = useState(0);
  const steps = useMemo(() => new Map(flow.steps.map(s => [s.id, s])), [flow]);
  // Keep a clicked neighbor in place for the second click. Recenter only on
  // explicit navigation, not when the inspector selection changes.
  const [id, setId] = useState(selection?.type === "edge" ? selection.center : selection?.id);
  const destination = selection?.type === "node" && selection.frame ? selection : undefined;
  useEffect(() => {
    if (!destination) return;
    setId(destination.id);
    setQuery("");
    setStart(0);
  }, [destination]);
  const focused = flow.focus === undefined ? undefined : flow.steps.find(step => route(step, flow.focus)?.active);
  const center = steps.get(id ?? "") ?? focused ?? flow.steps[0];
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => needle ? flow.steps.filter(s =>
    s.label.toLowerCase().includes(needle) || s.source.file.toLowerCase().includes(needle))
    : listed ? flow.steps : [], [flow, needle, listed]);
  const edges = useMemo(() => flow.edges.filter(e => e.from === center.id || e.to === center.id), [flow, center]);
  const page = edges.slice(start, start + pageSize);
  const visible = new Set([center.id, ...page.flatMap(e => [e.from, e.to])]);
  function jump(step: Step) {
    setId(step.id);
    setStart(0);
    setQuery("");
    select({ type: "node", id: step.id });
  }
  function stepButton(step: Step) {
    const change = step.change;
    const path = route(step, flow.focus);
    const canOpen = opens(step, flow);
    const diagram = diagramKind(flow);
    const label = title(step);
    return <div className="focus-row" key={step.id}>
      <button data-change={change} data-diagram={diagram} className="focus-step" style={cardStyle(path, step === center)}
        aria-pressed={selection?.type === "node" && selection.id === step.id}
        title={canOpen ? openHint : undefined} onClick={() => select({ type: "node", id: step.id })}
        onDoubleClick={() => canOpen && open(step)} onKeyDown={e => canOpen && enter(e, () => open(step))}>
        {label}<small>{diagram && !listed && `${role(step, diagram).type} · `}<PathBadge path={path}/>{path && " · "}
          {change && `${badges[change]}${step.source.file && " · "}`}
          {step.source.file && `${step.source.file}:${step.source.line}`}</small>
      </button>
      {!listed && (step !== center || needle) && <button onClick={() => jump(step)} aria-label={`Focus on ${label}`}>Focus</button>}
      {canOpen && <OpenButton label={label} open={() => open(step)}/>}
    </div>;
  }
  return <div className="focus-view">
    <label className="search"><Search size={15}/><input type="search"
      placeholder={`Search ${flow.steps.length} ${listed ? "entries" : "steps"} by label or file`}
      aria-label="Search by label or file" value={query} onChange={e => { setQuery(e.target.value); setStart(0); }}/></label>
    {needle || listed ? <>
      <small>{matches.length} {needle && "matching "}{listed ? "entries" : "steps"}</small>
      <Pager start={start} total={matches.length} move={setStart}/>
      {matches.slice(start, start + pageSize).map(stepButton)}
    </> : <>
      <small>Focus view · {flow.steps.length - visible.size} steps omitted · {edges.length} direct connections</small>
      <div className="focus-center">{stepButton(center)}</div>
      <Pager start={start} total={edges.length} move={setStart}/>
      {page.map(edge => {
        const outgoing = edge.from === center.id;
        const neighbor = steps.get(outgoing ? edge.to : edge.from)!;
        const path = route(edge, flow.focus);
        return <div className="focus-link" key={edge.id}>
          <button aria-pressed={selection?.type === "edge" && selection.id === edge.id}
            style={path && { color: path.color, opacity: path.muted ? .5 : 1 }} title={path?.label}
            onClick={() => select({ type: "edge", id: edge.id, center: center.id })}>
            {outgoing ? "To →" : "From ←"} {visibleLabel(edge, draft)}
          </button>
          {stepButton(neighbor)}
        </div>;
      })}
    </>}
  </div>;
}

export function Graph(props: Props) {
  if (props.flow.classDiagram) return <ClassDiagram {...props}/>;
  if (needsFocusView(props.flow)) {
    // A refiltered overview keeps its ID, so a new length also starts it afresh.
    return <FocusView key={props.flow.focus ?? props.flow.steps.length} {...props}/>;
  }
  return <ReactFlowProvider><Surface {...props}/></ReactFlowProvider>;
}
