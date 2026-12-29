import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { NodeReferences, WorkflowStory } from "../shared.js";
import { ArrowLeft, ArrowUpRight, Check, ChevronRight, CloudUpload, FileCode2, FolderOpen,
  GitBranch, Layers, LayoutList, PanelLeft, PanelRight, RefreshCw, Route, Search, Sparkles, Undo2, Workflow, X } from "lucide-react";
import { boundedInteger, isCallField, languages, locationKey, memberQuestion, sourceTarget, type Field, type Flow, type GraphLocation, type Section, type Snapshot, type Source, type Step } from "../shared.js";
import { editsFor, isModified, updateDraft, visibleLabel, type Draft } from "./draft.js";
import { Graph, needsFocusView, type Selection } from "./Graph.js";
import { collections, pin, useDiagram, type Pin } from "./diagram.js";
import { combine, colors } from "./combined.js";
import { DiagramTools } from "./DiagramTools.js";
import { actionTree, collapseSingles, containsStep, type ActionBranch } from "./actionTree.js";
import { collectionOverview, overview, type Collection, type OverviewItem } from "./overview.js";
import { compareSnapshot, groupChange, syntheticStep, withTraces, type ProjectView } from "./changes.js";
import { locationOf, request } from "./api.js";
import { Conversation, type Turn } from "./Agent.js";
import "@xyflow/react/dist/style.css";
import "./style.css";

type NavigationSite = Source | Pick<Source, "file"> | string;

const views = [
  ["command", "User action traces", Workflow],
  ["architecture", "Dependencies", Layers], ["projects", "CMake projects", FolderOpen],
  ["component", "Components", FileCode2], ["class", "Classes", Layers],
  ["logic", "Method & function logic", GitBranch],
  ["build", "Build declarations", Layers], ["directory", "Repository structure", FolderOpen],
  ["cmake-api", "Configured targets", Layers], ["ipc", "Inferred IPC links", Route],
  ["journey", "Call paths", Route],
] as const;
function viewOf(flow: Flow) {
  if (flow.id.startsWith("projects:") && flow.id !== "projects:overview") return "projects";
  if (flow.id.startsWith("class:")) return "class";
  if (flow.id.startsWith("directory:")) return "directory";
  if (flow.id.startsWith("build:")) return "build";
  if (flow.id.startsWith("cmake-api:")) return "cmake-api";
  if (flow.id.startsWith("ipc:")) return "ipc";
  if (flow.id.startsWith("command:")) return "command";
  return flow.kind;
}
const descriptions = {
  directory: "Repository structure", build: "Declared build dependencies", "cmake-api": "CMake configuration",
  command: "User action · inferred calls", ipc: "Inferred IPC dispatch", journey: "Inferred call path", architecture: "Component dependencies",
  projects: "Declared subprojects", component: "Classes & functions", class: "Class diagram", logic: "Logic flowchart",
};
function flowName(flow: Flow) {
  if (flow.id === "projects:overview") return `Project dependencies · ${flow.name}`;
  if (flow.id.startsWith("projects:")) return flow.name.replace(/\/CMakeLists\.txt$/i, "");
  return flow.name.replace(/^User Flow Diagram · /, "");
}
function changedTarget(flows: Flow[], file: string) {
  for (const flow of flows) {
    if (flow.kind !== "logic") continue;
    const step = flow.steps.find(s => s.source.file === file && s.change);
    if (step) return { flow, step };
  }
}

function referenceKey({ section, symbolId }: NodeReferences["groups"][number]) {
  return JSON.stringify([section, symbolId]);
}

function References({ revision, locations, jump, disabled }: {
  revision: string; locations: GraphLocation[]; jump: (location: GraphLocation) => void; disabled: boolean;
}) {
  const [result, setResult] = useState<NodeReferences>();
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(16);
  // The parent keys this panel by revision and original locations, not by
  // diagram labels. A new selection cancels even a multi-part lookup.
  const load = useEffectEvent(async (signal: AbortSignal) => {
    const groups = new Map<string, NodeReferences["groups"][number]>();
    const unresolved = new Set<string>();
    let sectionOnly = false;
    for (let i = 0; i < locations.length; i += 24) {
      const data = await request<NodeReferences>("references", { revision, locations: locations.slice(i, i + 24) }, signal);
      signal.throwIfAborted();
      sectionOnly ||= data.sectionOnly;
      for (const group of data.groups) groups.set(referenceKey(group), group);
      for (const name of data.unresolved) unresolved.add(name);
    }
    setResult({ groups: [...groups.values()], unresolved: [...unresolved], sectionOnly });
  });
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);
  if (failed) return <p role="alert">Couldn’t load references. Reload the project and try again.</p>;
  if (!result) return <p role="status">Finding references…</p>;
  return <section className="references" aria-label="References">
    <strong>References{result.sectionOnly && " · indexed sections only"}</strong>
    {!result.groups.length && <p>No resolved symbols for this step.</p>}
    {result.groups.map(group => <details open key={referenceKey(group)}>
      <summary>{group.name} <small>{group.kind} · {group.sites.length}</small></summary>
      {group.sites.slice(0, limit).map(({ role, file, line, context, location }, i) => {
        const label = <><small>{role === "both" ? "read + write" : role}{context && ` · ${context}`}</small>
          <code>{file}:{line}</code></>;
        return location ? <button key={i} disabled={disabled} onClick={() => jump(location)}>{label}</button>
          : <div key={i}>{label}</div>;
      })}
      {group.sites.length > limit && <button onClick={() => setLimit(limit + 32)}>Show more ({group.sites.length - limit})</button>}
    </details>)}
    {!!result.unresolved.length && <p>Unresolved: {result.unresolved.join(", ")}</p>}
  </section>;
}

function Connections({ flow, node, select, disabled }: {
  flow: Flow; node: Step; select: (selection: Selection) => void; disabled: boolean;
}) {
  const [limit, setLimit] = useState(12);
  const edges = flow.edges.filter(e => e.from === node.id || e.to === node.id);
  if (!edges.length) return null;
  const steps = new Map(flow.steps.map(s => [s.id, s]));
  return <section className="references" aria-label="Diagram connections">
    <details open={flow.kind === "architecture" || flow.kind === "component"}>
      <summary>Diagram connections ({edges.length})</summary>
      {edges.slice(0, limit).map(edge => {
        const outgoing = edge.from === node.id;
        const target = steps.get(outgoing ? edge.to : edge.from);
        return target && <button key={edge.id} disabled={disabled} onClick={() => select({ type: "node", id: target.id, frame: true })}>
          <small>{outgoing ? "Outgoing" : "Incoming"} · {edge.label || edge.kind || "linked"}</small>
          {target.label}
        </button>;
      })}
      {edges.length > limit && <button onClick={() => setLimit(limit + 24)}>Show more ({edges.length - limit})</button>}
    </details>
  </section>;
}

function ChangeTag({ status }: { status: Step["change"] }) {
  return status && <span className="change-tag" data-change={status}>{status === "added" ? "Added" : "Modified"}</span>;
}

async function readSection(current: ProjectView, section: string, signal: AbortSignal): Promise<ProjectView> {
  const detail = await request<Snapshot>("section", { revision: current.revision, section }, signal);
  if (!detail.section) return detail;
  // Keep repository-wide traces available while inspecting a section.
  const overviewExperiences = current.section ? current.overviewExperiences : current.experiences ?? [];
  return { ...detail, overviewExperiences };
}

async function readProject(section: string | undefined, signal: AbortSignal): Promise<ProjectView> {
  const overview = await request<Snapshot>("project", undefined, signal);
  if (!section || !overview.sections?.some(s => s.id === section)) return overview;
  return readSection(overview, section, signal);
}

function SidePanel({ id, visible, children }: {
  id: "explorer" | "inspector"; visible: boolean; children: ReactNode;
}) {
  const left = id === "explorer";
  const Panel = left ? "nav" : "aside";
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const [width, setWidth] = useState<number>();
  const [viewport, setViewport] = useState(window.innerWidth);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const overlay = viewport <= (left ? 850 : 680);
  const max = Math.floor(overlay ? viewport * .92 : (viewport <= 850 ? viewport - 348 : (viewport - 320) / 2));
  const min = Math.min(210, max);
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const size = clamp(width ?? (left ? Math.max(240, Math.min(340, viewport * .21)) : 344));
  const direction = left ? 1 : -1;
  return <div className={`side-panel ${id}-panel`} hidden={!visible} ref={panel} style={{ width: size }}>
    <Panel id={id}>{children}</Panel>
    <div className="panel-grip" role="separator" tabIndex={0} aria-label={`Resize ${id}`}
      aria-orientation="vertical" aria-controls={id} aria-valuemin={min} aria-valuemax={max}
      aria-valuenow={size} aria-valuetext={`${size} pixels`} title="Drag to resize · Double-click to reset"
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointer: e.pointerId, x: e.clientX, width: size };
        panel.current?.classList.add("resizing");
      }}
      onPointerMove={e => {
        const start = drag.current;
        if (start?.pointer === e.pointerId && e.currentTarget.hasPointerCapture(e.pointerId)) {
          setWidth(clamp(start.width + direction * (e.clientX - start.x)));
        }
      }}
      onLostPointerCapture={e => {
        if (drag.current?.pointer !== e.pointerId) return;
        drag.current = null;
        panel.current?.classList.remove("resizing");
      }}
      onDoubleClick={() => setWidth(undefined)}
      onKeyDown={e => {
        if (e.key === "Home") setWidth(min);
        else if (e.key === "End") setWidth(max);
        else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          setWidth(clamp(size + (e.key === "ArrowLeft" ? -1 : 1) * direction * (e.shiftKey ? 40 : 10)));
        } else return;
        e.preventDefault();
      }}/>
  </div>;
}

function OverviewEntry({ disabled, show }: { disabled: boolean; show: () => void }) {
  return <button type="button" className="overview-entry" disabled={disabled} onClick={show}><LayoutList size={14}/>Overview</button>;
}

function SectionPicker({ sections, current, disabled, open, show }: {
  sections: Section[]; current?: string; disabled: boolean; open: (id: string) => void;
  show: (sections: Section[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(40);
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => needle ? sections.filter(s => s.name.toLowerCase().includes(needle)) : sections, [sections, needle]);
  const row = (s: Section) => <button key={s.id} disabled={disabled || current === s.id}
    title={s.name} onClick={() => open(s.id)}><span>{s.name}</span><small>{s.count}</small></button>;
  if (sections.length === 1) return <div className="sections"><div className="section-list">{row(sections[0])}</div></div>;
  return <details className="sections">
    <summary>{sections.find(s => s.id === current)?.name ?? `Browse ${sections.length} sections`}</summary>
    <label className="search"><Search size={15}/><input type="search" placeholder="Find a section" aria-label="Find a section"
      value={query} onChange={e => { setQuery(e.target.value); setLimit(40); }}/></label>
    <div className="section-list">
      {matches.length > 1 && <OverviewEntry disabled={disabled} show={() => show(matches)}/>}
      {matches.slice(0, limit).map(row)}
      {!matches.length && <small>No matching sections</small>}
      {matches.length > limit && <button onClick={() => setLimit(limit + 40)}>Show more ({matches.length - limit})</button>}
    </div>
  </details>;
}

type Navigation = {
  current?: string; selected?: string; disabled: boolean; open: (id: string, step?: Step) => void;
  showGroup: (kind: string, name: string, items: OverviewItem[]) => void;
};

function actions(branch: ActionBranch, items: OverviewItem[] = []) {
  for (const child of branch.children.values()) actions(child, items);
  for (const item of branch.items) {
    items.push(item);
    if (item.options) actions(item.options, items);
  }
  return items;
}

function ActionList({ branch, title, searching, path = [], reveal, ...nav }: Omit<Navigation, "open"> & {
  branch: ActionBranch; title: string; searching: boolean; path?: string[]; reveal?: string;
  open: (id: string, step?: Step, folder?: string) => void;
}) {
  return <div className="action-list">
    {branch.children.size + branch.items.length > 1 &&
      <OverviewEntry disabled={nav.disabled} show={() => nav.showGroup("command", title, actions(branch))}/>}
    {[...branch.children].map(([name, child]) => {
      const folder = [...path, name].join(" / ");
      return <details key={name} open={searching || !!reveal && `${reveal} / `.startsWith(`${folder} / `)}>
        <summary>{name}</summary>
        <ActionList branch={child} title={folder} searching={searching} path={[...path, name]} reveal={reveal} {...nav}/>
      </details>;
    })}
    {branch.items.map(({ flow, label, folder, step, options, detail }) => {
      const active = flow.id === nav.current && (!step || step.id === nav.selected);
      const link = <button disabled={nav.disabled} className={active ? "current" : ""}
        title={detail ? `${label}\n${detail}` : label} onClick={() => nav.open(flow.id, step, folder)}>
        <span>{label}<ChangeTag status={step ? step.change : groupChange(flow.steps.map(s => s.change))}/>{detail && <small>{detail}</small>}</span>
      </button>;
      const choices = options && <ActionList branch={options} title={[...path, label].join(" / ")}
        searching={searching} path={path} reveal={reveal} {...nav}/>;
      return <div className="action-row" key={JSON.stringify([flow.id, label, step?.id, detail])}>
        {link}
        {options && (options.children.size + options.items.length > 1
          ? <details open={searching || active || (!!nav.selected && containsStep(options, nav.selected))}>
            <summary aria-label={`${label} options`} title="Show options"/>
            {choices}
          </details> : choices)}
      </div>;
    })}
  </div>;
}

function FlowGroup({ view: [kind, name, Icon], flows, filter, current, selected, disabled, open, showGroup, fileChanges }: Navigation & {
  view: typeof views[number]; flows: Flow[]; filter: string; fileChanges: Map<string, Step["change"]>;
}) {
  const [entrance, setEntrance] = useState<{ id: string; folder?: string }>();
  const tree = useMemo(() => {
    if (kind !== "command") return;
    const found = actionTree(flows, filter);
    // Wrapping the root also folds away a single level under the group's own name.
    return { ...found, top: collapseSingles({ items: [], children: new Map([[name, found.root]]) }) };
  }, [flows, kind, filter, name]);
  const group = useMemo(() => {
    if (kind === "command") return [];
    const needle = filter.trim().toLowerCase();
    return flows.filter(f => viewOf(f) === kind).flatMap(f => {
      const globalMatch = `${flowName(f)} ${f.scope ? languages[f.scope.language] : ""}`.toLowerCase().includes(needle);
      const multi = ["component", "build", "directory", "cmake-api", "ipc"].includes(kind);
      const sources = new Map<string, Step[]>();
      // Referenced declarations stay on the diagram, not in the caller's file groups.
      for (const s of f.ownedCount === undefined ? f.steps : f.steps.slice(0, f.ownedCount)) {
        const file = multi ? s.source.file : f.steps[0].source.file;
        if (!sources.has(file)) sources.set(file, []);
        sources.get(file)!.push(s);
      }
      if (!sources.size) sources.set("Unknown file", []);
      return [...sources].flatMap(([file, steps]) => {
        const match = needle ? steps.find(s => s.label.toLowerCase().includes(needle)) : undefined;
        if (!globalMatch && !match && (kind === "architecture" || !file.toLowerCase().includes(needle))) return [];
        const owned = steps.filter(s => !syntheticStep(f, s));
        return [{ f, file, match, status: groupChange(owned.map(s => s.change)), step: match ?? (sources.size > 1 ? steps[0] : undefined) }];
      });
    });
  }, [flows, kind, filter]);
  if (tree) {
    if (!tree.count) return null;
    const list = (branch: ActionBranch, title: string, path?: string[]) => <ActionList branch={branch} title={title}
      path={path} searching={!!filter.trim()} {...{current, selected, disabled, showGroup}}
      reveal={entrance && entrance.id === current ? entrance.folder : undefined}
      open={(id, step, folder) => { setEntrance({ id, folder }); open(id, step); }}/>;
    const [only] = tree.top.children;
    if (!only) return list(tree.top, name);
    const [title, root] = only;
    return <details className="traces" open={!!filter || tree.active.has(current ?? "")}>
      <summary><Icon size={15}/>{title}<small>{tree.count}</small></summary>
      <small>Inferred from source. Availability can vary by context.</small>
      {list(root, title, title === name ? [] : [title.slice(name.length + 3)])}
    </details>;
  }
  if (!group.length) return null;
  const show = (title: string, rows: typeof group) =>
    showGroup(kind, title, rows.map(({ f, step }) => ({ flow: f, label: flowName(f), step })));
  // `context` names the folder that a lone entry replaces.
  const link = ({ f, step, file, match, status }: typeof group[number], context?: string) => {
    const label = flowName(f).replace(` · ${file}`, "") || file;
    return <button key={`${f.id}:${file}`} disabled={disabled} className={f.id === current ? "current" : ""}
      title={step ? `${flowName(f)}\n${step.label}` : flowName(f)} onClick={() => open(f.id, step)}>
      {context === name && <Icon size={15}/>}
      <span>{label}<ChangeTag status={status}/>{match && <small>{match.label}</small>}
        {context && context !== label && <small>{context}</small>}</span>
    </button>;
  };
  if (group.length === 1) return link(group[0], name);
  const files = new Map<string, typeof group>();
  if (kind !== "architecture") for (const item of group) {
    const { file } = item;
    if (!files.has(file)) files.set(file, []);
    files.get(file)!.push(item);
  }
  return <details open={!!filter || group.length <= 10 || group.some(({ f }) => f.id === current)}>
    <summary><Icon size={15}/>{name}<small>{files.size || group.length}</small></summary>
    <div className="action-list">
      <OverviewEntry disabled={disabled} show={() => show(name, group)}/>
      {files.size > 1 ? [...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, paths]) => paths.length === 1
        ? link(paths[0], file)
        : <details key={file} open={!!filter || paths.some(({ f, step }) => f.id === current && (!step || f.steps.some(s => s.id === selected && s.source.file === file)))}>
          <summary title={file}>{file}<small>{paths.length}</small>
            {["logic", "component", "class", "journey"].includes(kind) && <ChangeTag status={fileChanges.get(file)}/>}</summary>
          <OverviewEntry disabled={disabled} show={() => show(file, paths)}/>
          {paths.map(path => link(path))}
        </details>) : group.map(row => link(row))}
    </div>
  </details>;
}

function Control({ field, draft, change }: { field: Field; draft: Draft; change: (f: Field, v: string) => void }) {
  const value = draft.get(field.id) ?? field.value;
  const options = field.kind === "boolean" ? ["true", "false"] : field.options;
  const name = field.kind === "invert" ? "Swap Yes / No" : field.label;
  return <div className="field">
    <label>
      <span>{name}</span>
      {field.kind === "invert"
        ? <button className="wide" aria-pressed={value === "true"} onClick={() => change(field, value === "true" ? "false" : "true")}>
          <GitBranch size={15}/>{value === "true" ? "Restore branches" : "Swap branches"}</button>
        : options
          ? <select value={value} onChange={e => change(field, e.target.value)}>
            {options.map(o => <option key={o}>{o}</option>)}</select>
          : field.kind === "string"
            ? <textarea rows={2} maxLength={8192} value={value} onChange={e => change(field, e.target.value)}/>
            : <input inputMode="decimal" value={value} onChange={e => change(field, e.target.value)}/>}
    </label>
    {draft.has(field.id) && <button className="revert" onClick={() => change(field, field.value)}><Undo2 size={13}/>Revert</button>}
  </div>;
}

function display(step: Step, flow: Flow, fields: Map<string, Field>, draft: Draft) {
  if (step.callEdit && draft.has(step.callEdit)) return `Remove: ${step.label}`;
  if (step.insertCall && draft.has(step.insertCall)) return `Insert ${draft.get(step.insertCall)}() before ${step.label}`;
  let text = step.label;
  if (flow.kind === "logic" && isModified(step, draft)) {
    // Only substitute exact spans. Abbreviated or whitespace-normalized previews may not match.
    if (text.length !== step.source.end - step.source.start) return "Edited · see inspector";
    for (const id of [...step.fields].reverse()) {
      if (!draft.has(id)) continue;
      const field = fields.get(id)!;
      const value = draft.get(id)!;
      text = text.slice(0, field.start - step.source.start)
        + (field.kind === "string" ? JSON.stringify(value) : value) + text.slice(field.end - step.source.start);
    }
  }
  if (step.kind === "decision") return flow.kind === "logic" ? text : `${text}?`;
  if (step.kind === "result") {
    const message = text.match(/\.send\((["'])(.+)\1\);?$/);
    if (message) return `Respond: ${message[2]}`;
  }
  return text.replace(/^const (\w+) = /, "Set $1 to ").replace(/^return /, "Return ").replace(/;$/, "");
}

function App() {
  const [snapshot, setSnapshot] = useState<ProjectView>();
  const online = snapshot?.explanationProvider === "openai";
  // The server omits the provider when the agent is switched off.
  const agent = !!snapshot?.explanationProvider;
  const [history, setHistory] = useState<string[]>([]);
  const [groupView, setGroupView] = useState<ReturnType<typeof overview> & { collection?: Collection["kind"] }>();
  const [overviewTrail, setOverviewTrail] = useState<string[]>([]);
  const [selection, select] = useState<Selection>();
  const [draft, setDraft] = useState<Draft>(new Map());
  const [detailsTab, setDetails] = useState(false);
  const details = detailsTab || !agent;
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [watchError, setWatchError] = useState("");
  const [diskChanged, setDiskChanged] = useState(false);
  const [pins, setPins] = useState<{ location: Pin; flow: Flow }[]>([]);
  const [comparing, setComparing] = useState(false);
  const [highlight, setHighlight] = useState<number>();
  const [compact, setCompact] = useState(true);
  const [savedSets, setSavedSets] = useState<ReturnType<typeof collections>>([]);
  const [story, setStory] = useState<WorkflowStory & { previous?: Selection }>();
  const [returnStory, setReturnStory] = useState<{ view: WorkflowStory; selection?: Selection }>();
  const [explainRequest, setExplainRequest] = useState<{ id: number; prompt: string }>();
  const [explained, setExplained] = useState(() => new Map<string, WorkflowStory>());
  const comparison = useMemo(() => !story && comparing && pins.length ? combine(pins, highlight, compact) : undefined,
    [story, comparing, pins, highlight, compact]);
  const pending = useRef<AbortController | null>(null);
  const [left, setLeft] = useState(window.innerWidth > 850);
  const [right, setRight] = useState(window.innerWidth > 680);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 850px)");
    const closeOverlay = () => { if (narrow.matches) setLeft(false); };
    narrow.addEventListener("change", closeOverlay);
    return () => narrow.removeEventListener("change", closeOverlay);
  }, []);
  function togglePanel(side: "left" | "right") {
    if (side === "left") {
      setLeft(!left);
      if (!left && window.innerWidth <= 850) setRight(false);
    } else {
      setRight(!right);
      if (!right && window.innerWidth <= 850) setLeft(false);
    }
  }
  const dialog = useRef<HTMLDialogElement>(null);
  const fields = useMemo(() => new Map(snapshot?.fields.map(f => [f.id, f])), [snapshot]);
  const fileChanges = useMemo(() => {
    const changes = new Map<string, Step["change"]>();
    const added = new Set(snapshot?.sourceChanges?.addedFiles);
    for (const [file, ranges] of snapshot?.sourceChanges?.files ?? []) {
      if (ranges.length) changes.set(file, added.has(file) ? "added" : "modified");
    }
    for (const id of draft.keys()) {
      const file = fields.get(id)?.file;
      if (file) changes.set(file, "modified");
    }
    return changes;
  }, [snapshot, draft, fields]);
  const flows = useMemo(() => snapshot ? withTraces(snapshot, draft) : [], [snapshot, draft]);
  const activeGroup = groupView && history.at(-1) === groupView.flow.id ? groupView : undefined;
  const group = !story && !comparison ? activeGroup : undefined;
  const base = activeGroup?.flow ?? flows.find(f => f.id === history.at(-1)) ?? flows[0];
  const readOnly = !!snapshot?.sections || !!comparison || !!story || !!group;
  const project = snapshot?.sections ? JSON.stringify([snapshot.projectId, snapshot.section ?? ""]) : snapshot?.projectId;
  const tracing = base && viewOf(base) === "command";
  const localDiagram = !snapshot?.sections && base && !activeGroup && !tracing && !needsFocusView(base);
  const editableDiagram = localDiagram && !readOnly;
  // Keep the diagram's undo/redo store tied to saved source, not each draft keystroke.
  const saved = localDiagram ? snapshot?.flows.find(f => f.id === base.id) : undefined;
  const diagram = useDiagram(saved, project, snapshot?.revision);
  const revealSource = !!(diagram.changed && selection?.type === "node" && selection.frame &&
    base.steps.some(s => s.id === selection.id) && !diagram.flow?.steps.some(s => s.id === selection.id));
  const flow = useMemo(() => {
    if (story) return story.diagram;
    if (comparison) return comparison.flow;
    if (!diagram.flow || !diagram.changed || revealSource) return base;
    if (!draft.size) return diagram.flow;
    const original = new Map(base.steps.map(s => [s.id, s]));
    return { ...diagram.flow, steps: diagram.flow.steps.map(s => original.get(s.id) ?? s) };
  }, [story, comparison, diagram, base, draft.size, revealSource]);
  const node = selection?.type === "node" ? flow?.steps.find(s => s.id === selection.id) : undefined;
  const reference = node && story?.references[node.id];
  const edge = selection?.type === "edge" ? flow?.edges.find(e => e.id === selection.id) : undefined;
  const activeFields = readOnly ? [] : node?.fields ?? (edge?.field ? [edge.field] : []);
  const source = node?.source ?? edge?.source ?? (edge?.field ? fields.get(edge.field) : undefined);
  const title = (step: Step) => story ? step.label : display(step, flow!, fields, draft);
  const selectedTitle = node ? title(node) : edge ? visibleLabel(edge, draft) || "Connection" : "Select a step";
  const check = flow?.kind === "logic" && node?.kind === "decision" && !isModified(node, draft)
    ? memberQuestion(node.label) : undefined;
  const changes = [...draft].map(([id, value]) => ({ field: fields.get(id)!, value }));
  const call = changes.find(c => isCallField(c.field));
  const insert = !readOnly && node?.insertCall ? fields.get(node.insertCall) : undefined;
  const removal = !readOnly && node?.callEdit ? fields.get(node.callEdit) : undefined;
  const scope = node?.scope ?? flow?.scope;
  const selected = node || edge ? selection : undefined;

  function choose(item?: Selection) {
    select(item);
    if (item) setDetails(true);
    if (item && window.innerWidth >= 680) setRight(true);
    setError(""); setMessage("");
  }
  function remove(item: Selection) {
    if (busy || !flow || !editableDiagram) return;
    const target = (item.type === "node" ? flow.steps : flow.edges).find(t => t.id === item.id);
    if (!target) return;
    if (isModified(target, draft) || (item.type === "node" && flow.edges.some(e =>
      (e.from === item.id || e.to === item.id) && isModified(e, draft)))) {
      return setError("Sync or revert this item's source changes before removing it from the diagram.");
    }
    try { diagram.remove(item.type, item.id); choose(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not remove the item"); }
  }

  function focus(next?: Flow, step?: Step) {
    setReturnStory(undefined);
    setStory(undefined);
    setComparing(false);
    const target = step ?? next?.steps.find(s => s.kind === "decision" && s.fields.length === 2)
      ?? next?.steps.find(s => s.kind === "decision" && s.fields.length)
      ?? next?.steps.find(s => s.fields.length) ?? next?.steps[0];
    select(target ? { type: "node", id: target.id, frame: true } : undefined);
  }
  function open(id: string, step?: Step, back = false) {
    if (pending.current) return;
    setHistory(prev => back ? prev.slice(0, -1) : prev.at(-1) === id ? prev : [...prev, id]);
    if (id === groupView?.flow.id) { focus(groupView.flow); select(undefined); }
    else focus(flows.find(f => f.id === id), step);
    if (step && window.innerWidth >= 680) setRight(true);
    if (window.innerWidth < 850) setLeft(false);
    if (window.innerWidth < 680) setRight(false);
  }
  function showGroup(kind: string, name: string, items: OverviewItem[]) {
    showOverview(overview(kind, name, items));
  }
  function showOverview(next: NonNullable<typeof groupView>) {
    if (pending.current || !next.flow.steps.length) return;
    if (draft.size) return setMessage("Sync or discard pending changes to view a group.");
    setGroupView(next);
    // Dropping the previous overview mustn't leave a Back step that goes nowhere.
    setHistory(prev => [...prev.filter(id => id !== groupView?.flow.id), next.flow.id].filter((id, i, all) => id !== all[i - 1]));
    focus(next.flow);
    choose();
    if (window.innerWidth <= 850) setLeft(false);
    if (window.innerWidth <= 680) setRight(false);
  }
  const currentSection = tracing && snapshot?.overviewExperiences ? "" : snapshot?.section ?? "";
  function addPin(stepId?: string) {
    if (!base) return;
    const location = pin(base, currentSection, stepId);
    if (pins.some(p => locationKey(p.location) === locationKey(location))) return setMessage("Already on the canvas.");
    if (pins.length >= 8) return setMessage("Remove a path first. A canvas holds eight selections.");
    setPins([...pins, { location, flow: base }]);
    setMessage("Added to canvas. Add another flow or open Canvas to compare.");
  }
  function showCanvas(items = pins) {
    if (!items.length) return;
    setReturnStory(undefined);
    setStory(undefined);
    setPins(items);
    setHighlight(undefined);
    setComparing(true);
    select(undefined);
    if (window.innerWidth <= 850) setLeft(false);
    if (window.innerWidth <= 680) setRight(false);
  }
  function clearStory() {
    if (story) select(story.previous);
    setStory(undefined);
    setReturnStory(undefined);
  }
  function showStory(turn: Turn) {
    if (!turn.story || draft.size || busy) return;
    if (base) setExplained(prev => new Map(prev).set(base.id, turn.story!));
    setReturnStory(undefined);
    setStory({ ...turn.story, previous: story ? story.previous : selected });
    choose();
    setDetails(false);
    if (window.innerWidth <= 850) setLeft(false);
    if (window.innerWidth <= 680) setRight(false);
  }
  function restoreCanvas(locations: Pin[]) {
    if (!snapshot) return;
    void run("Loading", async signal => {
      const sections = new Map([[snapshot.section ?? "", flows]]);
      const items = [];
      for (const loc of locations.slice(0, 8)) {
        if (!sections.has(loc.section)) {
          const detail = await readSection(snapshot, loc.section, signal);
          sections.set(loc.section, withTraces(compareSnapshot(undefined, detail)));
        }
        const item = sections.get(loc.section)!.find(f => f.id === loc.flowId);
        if (!item || (loc.stepId && !item.steps.some(s => s.id === loc.stepId))) continue;
        const location = pin(item, loc.section, loc.stepId);
        if (!loc.shape || location.shape === loc.shape) items.push({ location, flow: item });
      }
      signal.throwIfAborted();
      if (items.length !== locations.length) setMessage("Some paths changed or disappeared. Re-add them from Explorer.");
      showCanvas(items);
    });
  }
  function saveSet(name: string, remove = false) {
    if (!snapshot || !name || name.length > 64) return setMessage("Use a name of 1–64 characters.");
    if (savedSets.some(s => s.name === name) && !confirm(`${remove ? "Remove" : "Replace"} “${name}”?`)) return;
    try {
      setSavedSets(collections(snapshot.projectId, { name, items: remove ? [] : pins.map(p => p.location) }));
    } catch { setError("Could not save the collection. Check browser storage or remove an older collection."); }
  }
  function jump(loc: GraphLocation) {
    if (!snapshot) return;
    const restore = story && { view: story, selection: selected };
    const find = (items: Flow[]) => items.find(f => f.id === loc.flowId &&
      (!loc.stepId || f.steps.some(s => s.id === loc.stepId)));
    const command = loc.flowId.startsWith("command:");
    const displayedSection = command && snapshot.overviewExperiences ? "" : snapshot.section ?? "";
    if (loc.section === displayedSection) {
      const target = find(flows);
      if (target) {
        open(target.id, target.steps.find(s => s.id === loc.stepId));
        setReturnStory(restore);
      } else setError("The cited step is no longer available.");
      return;
    }
    void run("Loading", async signal => {
      const loaded = await readSection(snapshot, loc.section, signal);
      const next = compareSnapshot(snapshot, command ? { ...loaded, overviewExperiences: undefined } : loaded);
      signal.throwIfAborted();
      const target = find(withTraces(next));
      if (!target) throw new Error("The selected diagram no longer exists.");
      showProject(next, "section");
      setHistory([target.id]);
      focus(target, target.steps.find(s => s.id === loc.stepId));
      setReturnStory(restore);
    });
  }
  function edit(field: Field, value: string) {
    if (pending.current || readOnly) return;
    setDraft(prev => updateDraft(prev, field, value));
    setMessage("");
    setError("");
  }
  async function run(status: "Loading" | "Syncing", action: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(status);
    setError(""); setMessage("");
    try {
      await action(controller.signal);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy("");
        if (status === "Syncing") dialog.current?.close();
      }
    }
  }
  function showProject(next: ProjectView, action: "project" | "section" | "watch", site?: NavigationSite) {
    if (next.projectId !== snapshot?.projectId) {
      try { setSavedSets(collections(next.projectId)); } catch { setSavedSets([]); }
    }
    if (snapshot && (snapshot.revision !== next.revision || snapshot.sourceChanges?.base !== next.sourceChanges?.base)) {
      setPins([]);
      setExplained(new Map());
    }
    const changedSection = action === "section" || next.section !== snapshot?.section;
    next = compareSnapshot(snapshot, next);
    const available = withTraces(next);
    const target = typeof site === "string" ? changedTarget(next.flows, site) : site && sourceTarget(next.flows, site);
    if (site && !target) setMessage("The file is indexed, but no diagram covers this location.");
    const trail: string[] = [];
    if (action === "section" && next.section && (!snapshot?.section || tracing)) setOverviewTrail(history);
    const returning = action === "section" && !next.section && snapshot?.section;
    if (returning || !changedSection) {
      const ids = new Set(available.map(f => f.id));
      for (const id of returning ? overviewTrail : history) if (ids.has(id) && trail.at(-1) !== id) trail.push(id);
    }
    const previous = available.find(f => f.id === trail.at(-1));
    const traces = !target && !previous ? actionTree(available, "") : undefined;
    const defaultGroup = traces?.count
      ? overview("command", "User action traces", actions(collapseSingles(traces.root)))
      : undefined;
    const first = target?.flow ?? previous ?? defaultGroup?.flow
      ?? next.flows.find(f => viewOf(f) === "architecture")
      ?? next.flows.find(f => f.kind === "architecture")
      ?? next.flows[0];
    setSnapshot(next);
    setGroupView(defaultGroup);
    if (target && target.flow.id !== trail.at(-1)) trail.push(target.flow.id);
    setHistory(trail.length ? trail : first ? [first.id] : []);
    focus(first, target?.step ?? previous?.steps.find(s => s.id === node?.id && s.label === node.label));
    if (defaultGroup) select(undefined);
    if (changedSection) {
      setFilter("");
      if (window.innerWidth < 850) setLeft(false);
      if (window.innerWidth < 680) setRight(false);
    }
  }
  function load(action: "project" | "sync" | "section" = "project", section = "", site?: NavigationSite) {
    const sync = action === "sync";
    if (action === "project" && draft.size && !confirm("Discard all pending changes and reload from disk?")) return false;
    if (action === "section" && draft.size) return false;
    return run(sync ? "Syncing" : "Loading", async signal => {
      let next: ProjectView;
      if (sync) next = await request<Snapshot>("sync", { revision: snapshot!.revision, edits: editsFor(draft) }, signal);
      else if (action === "section") next = await readSection(snapshot!, section, signal);
      else next = await readProject(snapshot?.section, signal);
      signal.throwIfAborted();
      setDraft(new Map());
      setDiskChanged(false);
      if (!sync) showProject(next, action, site);
      else {
        setSnapshot(compareSnapshot(snapshot!, next));
        setGroupView(undefined);
        setHistory(prev => prev.filter(id => id !== groupView?.flow.id));
        setReturnStory(undefined);
        setPins([]);
        if (call) select(undefined);
        setMessage(`${draft.size} source change${draft.size === 1 ? "" : "s"} synced`);
      }
    });
  }
  useEffect(() => {
    void load();
    return () => { pending.current?.abort(); pending.current = null; };
  }, []);
  // Check both before and after a background scan: the user can keep navigating or editing.
  const refresh = useEffectEvent((expected: ProjectView, next?: ProjectView) => {
    if (snapshot !== expected || busy || pending.current) return false;
    if (draft.size) {
      setDiskChanged(true);
      return false;
    }
    if (document.querySelector("dialog[open]")) return false;
    if (next) {
      setDiskChanged(false);
      if (next.revision !== expected.revision || next.section !== expected.section ||
        next.sourceChanges?.base !== expected.sourceChanges?.base) showProject(next, "watch");
    }
    return true;
  });
  useEffect(() => {
    if (!snapshot?.watch) return;
    const initial = snapshot;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let version = "watchVersion" in initial && typeof initial.watchVersion === "string" ? initial.watchVersion : undefined;
    async function poll() {
      try {
        const result = await request<{version: string}>("watch", undefined, signal);
        if (signal.aborted) return;
        if (version !== undefined && result.version !== version) {
          if (!refresh(initial)) return;
          const next = await readProject(initial.section, signal);
          if (signal.aborted || !refresh(initial, next)) return;
        }
        version = result.version;
        setWatchError("");
      } catch (e) {
        if (!signal.aborted) setWatchError(e instanceof Error ? e.message : "File watching unavailable.");
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, 2000);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [snapshot]);
  useEffect(() => {
    if (!draft.size) return;
    function warn(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft.size]);
  const invalid = changes.some(({field, value}) => field.kind === "number" &&
    (field.integerOnly ? !boundedInteger(value) : !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))));
  const notice = error || message;
  const watchNotice = diskChanged && draft.size
    ? "Files changed on disk. Your draft is preserved. Revert or discard it to refresh."
    : snapshot?.watch && watchError;
  const openSection = (id: string, step?: Step) => {
    if (step?.id.startsWith("cmake-api:")) return void load("section", id, { file: step.source.file });
    const pinpoint = step?.id.startsWith("manifest:") || tracing || flow && ["ipc", "build"].includes(viewOf(flow));
    void load("section", id, pinpoint ? step?.source : undefined);
  };
  const drill = (step: Step) => {
    if (busy) return;
    if (story) return jump(story.references[step.id].origins[0]);
    if (comparison) {
      const original = comparison.origins.get(step.id)?.[0];
      if (original) jump(original);
      return;
    }
    if (group) {
      if (step.opens && group.collection === "sections") return openSection(step.opens);
      if (step.opens && group.collection === "changes") return showFile(step.opens);
      if (step.opens && group.collection === "saved") {
        const saved = savedSets.find(item => item.name === step.opens);
        if (saved) restoreCanvas(saved.items);
        else setMessage("That saved canvas was removed.");
        return;
      }
      const target = group.origins.get(step.id);
      if (target) open(target.flowId, flows.find(f => f.id === target.flowId)?.steps.find(s => s.id === target.stepId));
      return;
    }
    if (tracing && step.section === snapshot?.section) {
      const target = sourceTarget(flows, step.source);
      if (target) open(target.flow.id, target.step);
      else setMessage("The source is indexed, but no method diagram covers this line.");
    } else if (step.section) openSection(step.section, step);
    else if (step.opens) open(step.opens);
  };
  if (!snapshot) return <div className="empty project-loading">
    <Workflow size={32} aria-hidden="true"/>
    {error ? <>
      <p role="alert">We couldn’t open this project.</p>
      <button className="reset" style={{ position: "static" }} onClick={() => void load()}>Try again</button>
    </> : <p role="status">Getting your project ready…</p>}
  </div>;
  const sectionName = snapshot.sections?.find(s => s.id === snapshot.section)?.name;
  const changedSections = new Map(snapshot.sourceChanges?.fileSections);
  function showFile(file: string) {
    const section = changedSections.get(file) ?? "";
    if (section !== (snapshot?.section ?? "")) {
      void load("section", section, file);
      return;
    }
    const target = changedTarget(flows, file);
    if (target) open(target.flow.id, target.step);
    else { setFilter(file); setMessage("No method diagram covers this change. Showing matches for the file."); }
  }
  const map = flow?.id.startsWith("projects:");
  const build = map && flows.find(f => f.id === "build:overview");
  const dependsOn = new Map<string, string[]>();
  if (map) {
    const names = new Map(flow.steps.map(s => [s.id, s.label.replace(/\/CMakeLists\.txt$/i, "")]));
    for (const { from, to, label } of flow.edges) {
      if (label !== "depends on") continue;
      const targets = dependsOn.get(from) ?? [];
      targets.push(names.get(to)!);
      dependsOn.set(from, targets);
    }
  }
  // An overview already lists its entries in the workspace.
  const destinations = !group && (flow?.kind === "component" || flow?.kind === "architecture")
    ? flow.steps.filter(step => step.opens || step.section) : [];
  const groupLocation = ({ flowId, stepId }: Omit<GraphLocation, "section">) => ({
    section: flowId.startsWith("command:") && snapshot.overviewExperiences ? "" : currentSection, flowId, stepId,
  });
  const groupTarget = node && group?.origins.get(node.id);
  const visible = story ? [...new Map(Object.values(story.references).flatMap(r => r.origins).map(({ section, flowId }) =>
    [locationKey({ section, flowId }), { section, flowId }])).values()] :
    comparison ? pins.map(p => locationOf(p.location)) :
    group ? [...group.origins.values()].slice(0, 8).map(groupLocation) :
    base ? [{ section: currentSection, flowId: base.id, stepId: node?.id }] : [];
  const storySources = reference?.origins ?? (story && edge ? [...new Map([edge.from, edge.to]
    .flatMap(id => story.references[id].origins).map(hit => [locationKey(hit), hit])).values()] : undefined);
  const origins = storySources ?? (node && comparison?.origins.get(node.id)) ?? (groupTarget ? [groupLocation(groupTarget)] : []);
  const referenceLocations = !node ? [] : story || comparison || group ? origins.map(locationOf)
    : [{ section: currentSection, flowId: base.id, stepId: node.id }];
  const context = [...new Map([...origins, ...visible].map(loc => [locationKey(loc), loc])).values()];
  const changedFiles = [...fileChanges].map(([file, status]) =>
    <button key={file} disabled={!!busy || (!!draft.size && !!snapshot.sections)} onClick={() => showFile(file)}>
      <span>{file}</span><ChangeTag status={status}/></button>);
  const savedCanvases = savedSets.map(item => <div className="saved-row" key={item.name}>
    <button title="Saved canvas" disabled={!!busy || !!draft.size} onClick={() => restoreCanvas(item.items)}>
      <Layers size={14}/>{item.name}</button>
    <button aria-label={`Remove ${item.name}`} onClick={() => saveSet(item.name, true)}><X size={14}/></button>
  </div>);
  const scanNotes = snapshot.diagnostics.map((d, i) => <p key={i}>{d}</p>);
  return <>
    <header>
      <strong className="brand"><Workflow size={28}/>decodegraph</strong>
      <button title="Toggle explorer" aria-label="Toggle explorer" aria-expanded={left} aria-controls="explorer" onClick={() => togglePanel("left")}><PanelLeft size={17}/></button>
      <span className="project"><Layers size={16}/>Components · {snapshot.project}</span>
      <div className="spacer"/>
      <span className="status">{busy || (draft.size ? `${draft.size} pending` : readOnly ? "Read-only" : "Code in sync")}
        {snapshot.watch && (watchError ? " · Watch unavailable" : " · Watching")}</span>
      <button disabled={!!busy} title="Reload from disk" aria-label="Reload from disk" onClick={() => void load()}><RefreshCw size={16}/></button>
      {!readOnly && <button className="primary" disabled={!draft.size || !!busy || invalid} onClick={() => dialog.current?.showModal()}>
        <CloudUpload size={17}/>Sync{draft.size > 0 && ` (${draft.size})`}</button>}
      <button title="Toggle inspector" aria-label="Toggle inspector" aria-expanded={right} aria-controls="inspector" onClick={() => togglePanel("right")}><PanelRight size={17}/></button>
    </header>
    {watchNotice && <div role="alert" className="notice warning">{watchNotice}</div>}
    {notice && <div role="status" className={`notice ${error ? "error" : ""}`}>{notice}
      <button aria-label="Dismiss" onClick={() => {setError(""); setMessage("");}}><X size={15}/></button></div>}
    <main>
      <SidePanel id="explorer" visible={left}>
        <div className="section-title">Explorer <small>{snapshot.fileCount} files</small>
          <button aria-label="Collapse explorer" onClick={() => setLeft(false)}><ChevronRight className="reverse" size={17}/></button></div>
        {snapshot.sections && <SectionPicker key={snapshot.section ?? ""} sections={snapshot.sections}
          current={snapshot.section} disabled={!!busy} open={openSection}
          show={items => showOverview(collectionOverview({ kind: "sections", items }))}/>}
        <label className="search"><Search size={15}/><input type="search" placeholder="Find a flow or step" aria-label="Find a flow or step" value={filter} onChange={e => setFilter(e.target.value)}/></label>
        <div className="collections">
          {fileChanges.size === 1 ? <div className="changed-files"><div className="section-list">{changedFiles}</div></div>
            : !!fileChanges.size && <details className="changed-files">
              <summary>Changed files ({fileChanges.size})</summary>
              <div className="section-list">
                <OverviewEntry disabled={!!busy} show={() => showOverview(collectionOverview({ kind: "changes", items: fileChanges }))}/>
                {changedFiles}
              </div>
            </details>}
          {!!pins.length && <button className="wide" disabled={!!busy || !!draft.size} onClick={() => showCanvas()}><Layers size={15}/>Canvas · {pins.length}</button>}
          {savedSets.length === 1 ? savedCanvases : !!savedSets.length && <details>
            <summary>Saved canvases ({savedSets.length})</summary>
            <OverviewEntry disabled={!!busy} show={() => showOverview(collectionOverview({ kind: "saved", items: savedSets }))}/>
            {savedCanvases}
          </details>}
        </div>
        <div className="tree">
          {views.map(view => <FlowGroup key={`${snapshot.section}:${view[0]}`} {...{view, flows, filter, open, showGroup, fileChanges}}
            disabled={!!busy} current={activeGroup ? history.at(-2) : base?.id} selected={node?.id}/>)}
        </div>
        {snapshot.diagnostics.length === 1 ? <div className="diagnostics">{scanNotes}</div>
          : !!snapshot.diagnostics.length && <details className="diagnostics">
            <summary>{snapshot.diagnostics.length} scan notes</summary>{scanNotes}</details>}
        <footer><i/>{online ? "Online chat · OpenAI" : "Local workspace"}</footer>

      </SidePanel>
      {!left && <button className="rail" aria-controls="explorer" aria-label="Expand explorer" onClick={() => togglePanel("left")}><ChevronRight size={17}/></button>}
      <section className="workspace">
        {snapshot.section && <div className="toolbar breadcrumb">
          <button disabled={!!busy} onClick={() => openSection("")}><ArrowLeft size={15}/>Back to repository</button>
          <span title={sectionName}>{sectionName}</span>
        </div>}
        {flow ? <>
          <div className="toolbar workspace-tools">
            {story ? <button disabled={!!busy} onClick={clearStory}><ArrowLeft size={16}/>{comparing ? "Back to canvas" : "Back to source"}</button> :
              returnStory ? <button disabled={!!busy || !!draft.size} onClick={() => {
                setStory({ ...returnStory.view, previous: selected });
                select(returnStory.selection);
                setReturnStory(undefined);
              }}><ArrowLeft size={16}/>Back to workflow</button> :
              comparison ? <button disabled={!!busy} onClick={() => focus(base)}><ArrowLeft size={16}/>Back</button> :
              history.length > 1 && <button aria-label="Previous view" disabled={!!busy} onClick={() => open(history.at(-2)!, undefined, true)}><ArrowLeft size={16}/></button>}
            <div className="heading"><small>{story ? `Temporary AI workflow${story.partial ? " · Partial" : ""}` :
              comparison ? `Combined canvas${comparison.flow.partial ? " · Partial" : ""}` : group ? "Explorer overview" : descriptions[viewOf(flow)]}
              {flow.scope && ` · ${languages[flow.scope.language]}`} · {flow.steps.length} {group ? "entries" : "steps"}
              {!story && diagram.changed && " · Customized"}</small>
              <h1 title={flowName(flow)}>{flow.kind === "logic" ? flow.name.split(" · ")[0] : flowName(flow)}</h1></div>
            {agent && !group && !comparison && <button role="switch" aria-checked={!!story} className="explain-toggle"
              disabled={!!busy || !!draft.size}
              title={story ? "Switch back to technical flowchart" : "Simplify and explain this flowchart"}
              onClick={() => {
                if (story) return clearStory();
                const cached = base && explained.get(base.id);
                if (cached) {
                  setStory({ ...cached, previous: selected });
                  select(undefined);
                  return;
                }
                setRight(true);
                setDetails(false);
                setExplainRequest({ id: Date.now(),
                  prompt: `Explain and simplify this flowchart (${base ? flowName(base) : "current"}) into fewer, clearer steps.` });
              }}><Sparkles size={14}/>Explain<i className="toggle-track"/></button>}
            {story || group ? null : comparison ? <>
              <button aria-pressed={!compact} onClick={() => {setCompact(!compact); select(undefined);}}>{compact ? "Expand shared" : "Collapse shared"}</button>
              <button className="outlined" onClick={() => { const name = prompt("Name this canvas")?.trim(); if (name) saveSet(name); }}>Save canvas</button>
            </> : <>
              <button disabled={!!busy || !!draft.size} onClick={() => addPin()} title="Add the saved source flow to the canvas">+ Add flow</button>
              {!!pins.length && <button disabled={!!busy || !!draft.size} onClick={() => showCanvas()}>Canvas ({pins.length})</button>}
            </>}
          </div>
          {comparison && <div className="toolbar paths">
            {pins.map(({ flow: f, location }, i) => {
              const name = f.steps.find(s => s.id === location.stepId)?.label ?? flowName(f);
              return <div key={locationKey(location)} style={{ borderColor: colors[i] }}>
                <button aria-pressed={highlight === i} title={`Highlight ${name}`} onClick={() => setHighlight(highlight === i ? undefined : i)}>
                  <span>{i + 1} · {name}</span></button>
                <button aria-label={`Remove ${name}`} onClick={() => {
                  setHighlight(undefined); select(undefined);
                  setPins(pins.filter((_, j) => i !== j));
                  if (pins.length === 1) focus(base);
                }}><X size={13}/></button>
              </div>;
            })}
          </div>}
          {map && <div className="map-key">
            <span>Contains</span><span>Depends on</span>
            <small>Declared in CMake · conditional links included</small>
            {build && <button disabled={!!busy}
              onClick={() => open(build.id, build.steps.find(s => s.kind === "entry" && s.source.file === flow.steps[0]?.source.file))}>
              All build links <ArrowUpRight size={14}/></button>}
          </div>}
          {editableDiagram && (revealSource ? <div className="toolbar">Showing a step hidden in your customized diagram.
            <button onClick={() => choose()}>Return to custom layout</button></div> :
            <DiagramTools key={flow.id} {...{diagram, remove}} select={choose} selection={selected} disabled={!!busy}/>)}
          <div className="canvas">
            <Graph key={JSON.stringify([project, snapshot.revision, flow.id])} {...{flow, draft, title, remove}} readOnly={readOnly || !!tracing || revealSource}
              selection={selected} project={project!} select={item => {choose(item); if (item) setRight(true);}}
              open={drill}/>
          </div>
        </> : <div className="empty">{busy || error || (readOnly ? "No flows here. Choose another section in Explorer." :
          "No supported functions found. Check scan notes or open a different project.")}</div>}
      </section>
      {!right && <button className="rail" aria-controls="inspector" aria-label="Expand inspector" onClick={() => togglePanel("right")}><ChevronRight className="reverse" size={17}/></button>}
      <SidePanel id="inspector" visible={right}>
        <div className="section-title chat-tabs"><button aria-label="Collapse inspector" onClick={() => setRight(false)}><ChevronRight size={17}/></button>
          {agent ? <>
            <button aria-pressed={!details} onClick={() => setDetails(false)}><Sparkles size={14}/>Chat</button>
            <button aria-pressed={details} onClick={() => setDetails(true)}>Details</button>
          </> : <span>Details</span>}
        </div>
        {agent && <Conversation key={snapshot.revision} hidden={details} {...{ online, jump, clearStory }} section={currentSection}
          canvas={showStory} explain={explainRequest} revision={snapshot.revision} disabled={!!busy || !!draft.size}
          subject={story ? story.diagram.name : comparison ? `Canvas · ${pins.length} selections` : base ? flowName(base) : snapshot.project}
          context={context.slice(0, 8).map(locationOf)}/>}
        <div className="inspector" hidden={!details}>
          <small>{node?.kind ?? (edge ? "Connection" : "Flowchart")}{scope && ` · ${languages[scope.language]}`}</small>
          <h2>{selectedTitle}<ChangeTag status={node?.change}/></h2>
          {check && <p>Checks: {check}</p>}
          {reference && <>
            {node?.handoff && <p><strong>{node.handoff.from}</strong><br/>{node.handoff.relation}<br/>
              <strong>{node.handoff.to}</strong></p>}
            <p>{reference.detail}</p>
          </>}
          {storySources?.map(hit => <button className="source source-link" disabled={!!busy} key={locationKey(hit)}
            onClick={() => jump(hit)}>{hit.label} · {hit.source.file}:{hit.source.line}</button>)}
          {source?.file && !story && (node?.members ?? [source]).map(s =>
            <div key={`${s.file}:${s.start}:${s.end}`} className="source"><FileCode2 size={14}/>{s.file}:{s.line}</div>)}
          {node?.scope && <p>{[node.scope.module, ...node.scope.containers].join(" / ")}
            {node.scope.wrappers.map((wrapper, i) => <span key={i}><br/>@{wrapper}</span>)}</p>}
          {right && details && referenceLocations.length > 0 && <References key={JSON.stringify([snapshot.revision, referenceLocations])}
            revision={snapshot.revision} locations={referenceLocations} jump={jump} disabled={!!busy}/>}
          {right && details && node && flow && !group && <Connections key={`${flow.id}:${node.id}`} flow={flow} node={node} select={choose} disabled={!!busy}/>}
          {node && comparison?.origins.get(node.id)?.map(loc => <button key={locationKey(loc)} disabled={!!busy} className="wide" onClick={() => jump(loc)}>
            Open original step <ArrowUpRight size={15}/></button>)}
          {node && !story && !comparison && (node.section || node.opens || (tracing && !snapshot.sections)) && <button disabled={!!busy} className="wide" onClick={() => drill(node)}>
            {tracing ? "Explore implementation" : node.id.startsWith("manifest:") ? "Open CMake declarations" : node.section ? "Open section" : "Open flow"} <ArrowUpRight size={15}/></button>}
          {node && !group && !story && !comparison && <button disabled={!!busy || !!draft.size} className="wide" onClick={() => addPin(node.id)}>+ Add step to canvas</button>}
          {destinations.length > 0 && destinations.length <= 150 && <div className="destinations">
            <small>{map ? "Explore this project" : "Open a diagram"}</small>
            {destinations.map(step => <button key={step.id} disabled={!!busy} onClick={() => drill(step)}>
              <span>{step.label}<ChangeTag status={step.change}/>
                {dependsOn.has(step.id) && <small>Depends on: {dependsOn.get(step.id)!.join(", ")}</small>}
              </span><ArrowUpRight size={14}/>
            </button>)}
          </div>}
          {edge && flow && <p>{title(flow.steps.find(s => s.id === edge.from)!)} <ChevronRight size={12}/> {title(flow.steps.find(s => s.id === edge.to)!)}</p>}
          {activeFields.length > 0 ? <fieldset disabled={!!busy || !!call}>
            <legend>{edge ? "Branch behavior" : "Editable values"}</legend>
            {activeFields.map(id => <Control key={id} field={fields.get(id)!} draft={draft} change={edit}/>)}
            {activeFields.some(id => fields.get(id)?.integerOnly) && <small>Whole numbers from 0 to 2,147,483,647.</small>}
          </fieldset> : <p>{!selected ? "Choose a step or a connection to inspect its source." :
            story ? "Select a source line to return to the original diagram." : group ? "Open an entry to explore it." : readOnly ? "This repository is read-only." : "This item has no directly editable values."}</p>}
          {(insert || removal) && <fieldset disabled={!!busy}>
            <legend>Change source on Sync</legend>
            {insert && <div className="field"><label><span>Insert call before this step</span>
              <select disabled={!!draft.size && !draft.has(insert.id)} value={draft.get(insert.id) ?? ""}
                onChange={e => edit(insert, e.target.value)}>
                <option value="">No insertion</option>
                {insert.options?.map(name => <option key={name} value={name}>{name}()</option>)}
              </select>
            </label></div>}
            {removal && <button className="wide" disabled={!!draft.size && !draft.has(removal.id)}
              onClick={() => edit(removal, draft.has(removal.id) ? "false" : "true")}>
              {draft.has(removal.id) ? "Undo call removal" : "Remove call from code"}</button>}
            <p>Sync call changes separately. The function definition stays in place.</p>
          </fieldset>}
          {!readOnly && edge?.field && <p>Swapping both paths negates this condition once. Other branches stay unchanged.</p>}
          {!readOnly && node?.kind === "decision" && flow?.edges.some(e => e.from === node.id && e.field) &&
            <p>Select a Yes or No edge to swap its two branches.</p>}
          {call && <p>{call.field.label}. Sync or discard this operation before editing other source fields.</p>}
          {invalid && <p role="alert">Check the numeric range and remove any leading zeros.</p>}
          {!!draft.size && <button className="wide" disabled={!!busy} onClick={() => {
            if (confirm("Discard all pending source changes?")) { setDraft(new Map()); setError(""); }
          }}><Undo2 size={15}/>Discard changes</button>}
        </div>
        {details && <footer>{group ? "Click to inspect. Double-click or press Enter to open an entry." :
          flow && needsFocusView(flow) ? "Focus view shows one step and its direct connections." :
          destinations.length ? "Click to inspect. Double-click or press Enter to open a linked step." :
          "Moving and resizing boxes only changes your local layout."}</footer>}
      </SidePanel>
    </main>
    <dialog ref={dialog} onCancel={e => { if (busy) e.preventDefault(); }}>
      <small>Review changes</small><h2>Sync {draft.size} source change{draft.size === 1 ? "" : "s"}</h2>
      {changes.map(({field, value}) => <div className="diff" key={field.id}>
        <b>{field.file}:{field.line}</b> · {field.label}
        {field.kind === "insertCall" ? <ins>{value}()</ins>
          : field.kind === "removeCall" ? <del>{field.label}</del>
          : <div><del>{field.kind === "invert" ? "Original branches" : JSON.stringify(field.value)}</del>
            <ins>{field.kind === "invert" ? "Inverted branches" : JSON.stringify(value)}</ins></div>}
      </div>)}
      <p>Writes the listed changes to disk. Syntax is checked; your project is not executed.</p>
      {call && <p>Saved diagram edits that no longer match the new structure won't be applied.</p>}
      <div className="actions"><button disabled={!!busy} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="primary" disabled={!!busy || invalid || !draft.size} onClick={() => void load("sync")}><Check size={16}/>{busy || "Sync to code"}</button></div>
    </dialog>
  </>;
}

createRoot(document.getElementById("root")!).render(<App/>);
