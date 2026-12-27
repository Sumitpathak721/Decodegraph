import { useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import type { Flow, GraphLocation, Step } from "../shared.js";

const maxEdits = 2000;
const maxSize = 1_000_000;
const id = z.string().min(1).max(4096);
const edit = z.strictObject({ type: z.literal("remove"), target: z.enum(["node", "edge"]), id });
const saved = z.strictObject({ shape: z.string().regex(/^[\da-f]{16}$/), edits: z.array(edit).max(maxEdits) });
type DiagramEdit = z.infer<typeof edit>;
type StorageAccess = () => Pick<Storage, "getItem" | "setItem" | "removeItem">;

function normalizedLabel(step: Step) {
  if (step.kind === "entry" || !step.fields.length) return step.label;
  // Steps list field IDs, not spans. Only mask strings when all candidate
  // values and comparison operators are editable; otherwise keep structural
  // strings (e.g. HTTP methods) intact while allowing numeric threshold edits.
  const tokens = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b(?:\d+(?:\.\d+)?|[Tt]rue|[Ff]alse)\b|[!=]==|[<>]=?/g;
  let candidates = 0;
  const normalized = step.label.replace(tokens, token => {
    if (/^["'](?:\/|\.{1,2}\/|[a-z][\w+.-]*:)/i.test(token)) return token;
    candidates++;
    return /^[!=<>]/.test(token) ? token : "#";
  });
  if (candidates === step.fields.length) return normalized;
  return step.label.replace(tokens, token => /^[\dTtFf]/.test(token) ? "#" : token);
}

function fingerprint(flow: Flow) {
  // Analyzer IDs are ordinal. For repeated shapes like notify(#), include
  // the concrete labels in order so a swap cannot transfer a hidden node.
  const labels = flow.steps.map(s => flow.kind === "logic" ? normalizedLabel(s) : s.label);
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const structure = JSON.stringify([
    flow.id, flow.kind, flow.name, flow.scope,
    flow.steps.map((s, i) => [s.id, s.kind, s.source.file, s.scope, s.opens,
      counts.get(labels[i]) === 1 ? labels[i] : s.label]),
    flow.edges.map(e => [e.id, e.from, e.to, e.label]),
  ]);
  // Persist only a compact change detector, never source-derived labels or spans.
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < structure.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(structure.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

const collection = z.strictObject({
  name: z.string().trim().min(1).max(64),
  items: z.array(z.strictObject({
    section: z.string().max(4096), flowId: id, stepId: id.optional(), shape: z.string().length(16),
  })).min(1).max(8),
});
export type Pin = GraphLocation & { shape?: string };
export function pin(flow: Flow, section: string, stepId?: string) {
  return { section, flowId: flow.id, stepId, shape: fingerprint(flow) };
}
export function collections(projectId: string, update?: { name: string; items: Pin[] }) {
  const key = `decodegraph:collections:1:${projectId}`;
  const raw = localStorage.getItem(key) ?? "[]";
  if (raw.length > maxSize) throw new Error("Canvas storage is full.");
  const current = z.array(collection).max(24).parse(JSON.parse(raw));
  if (!update) return current;
  const next = current.filter(item => item.name !== update.name);
  if (update.items.length) next.unshift(collection.parse(update));
  const json = JSON.stringify(next);
  if (next.length > 24 || json.length > maxSize) throw new Error("Remove an older collection first.");
  localStorage.setItem(key, json);
  return next;
}

// Replaying the same validated operations for storage and live edits keeps undo
// atomic: removing a node also removes all of its current connections.
export function applyDiagram(base: Flow, edits: readonly DiagramEdit[]): Flow {
  if (!edits.length) return base;
  const steps = new Map(base.steps.map(step => [step.id, step]));
  const edges = new Map(base.edges.map(edge => [edge.id, edge]));
  for (const { target, id } of edits) {
    if (target === "edge") {
      if (!edges.delete(id)) throw new Error("Connection no longer exists.");
    } else {
      if (!steps.delete(id)) throw new Error("Node no longer exists.");
      for (const [key, edge] of edges) {
        if (edge.from === id || edge.to === id) edges.delete(key);
      }
    }
  }
  return { ...base, steps: [...steps.values()], edges: [...edges.values()] };
}

// One store per mounted view. Commits are synchronous, so consecutive edits see
// each other even before React renders the next snapshot.
export function createDiagram(base: Flow | undefined, projectId: string | undefined,
  storage: StorageAccess = () => localStorage) {
  const key = base && projectId ? `decodegraph:diagram:1:${JSON.stringify([projectId, base.id])}` : undefined;
  const shape = base && fingerprint(base);
  const listeners = new Set<() => void>();
  const unavailable = "Diagram storage unavailable. Changes may be lost when switching views or reloading.";
  let edits: DiagramEdit[] = [];
  let undone: DiagramEdit[] = [];
  let flow = base;
  let warning = "";
  let mismatch = "";
  if (base && key) {
    let raw: string | null = null;
    try { raw = storage().getItem(key); } catch { warning = unavailable; }
    if (raw !== null) {
      try {
        if (raw.length > maxSize) throw new Error("Diagram too large.");
        const data = saved.parse(JSON.parse(raw));
        if (data.shape !== shape) {
          mismatch = "Source structure changed. Use Reset diagram to clear the old edits before making new ones.";
        } else {
          flow = applyDiagram(base, data.edits);
          edits = data.edits;
        }
      } catch { warning = "Invalid saved diagram edits were ignored."; }
    }
  }

  function commit(next: DiagramEdit[], nextUndone: DiagramEdit[] = []) {
    if (!base || !key) throw new Error("Open a project flow first.");
    if (next.length && mismatch) throw new Error(mismatch);
    if (next.length > maxEdits) throw new Error("Diagram history is full. Undo or reset before adding more edits.");
    const nextFlow = applyDiagram(base, next);
    const raw = JSON.stringify({ shape, edits: next });
    if (raw.length > maxSize) throw new Error("Diagram is too large to save. Undo or reset some edits.");
    try {
      if (next.length) storage().setItem(key, raw);
      else storage().removeItem(key);
      mismatch = "";
      warning = "";
    } catch { warning = unavailable; }
    edits = next;
    undone = nextUndone;
    flow = nextFlow;
    snapshot = current();
    listeners.forEach(notify => notify());
  }

  function current() {
    return {
      flow, warning: warning || mismatch, changed: flow !== base, canUndo: edits.length > 0,
      canRedo: undone.length > 0,
      remove(target: "node" | "edge", id: string) {
        const items = target === "node" ? flow?.steps : flow?.edges;
        if (items?.some(item => item.id === id)) commit([...edits, edit.parse({ type: "remove", target, id })]);
      },
      undo() {
        const last = edits.at(-1);
        if (last) commit(edits.slice(0, -1), [...undone, last]);
      },
      redo() {
        const last = undone.at(-1);
        if (last) commit([...edits, last], undone.slice(0, -1));
      },
      reset() { if (key) commit([]); },
    };
  }
  let snapshot = current();
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

export function useDiagram(base: Flow | undefined, projectId: string | undefined, revision: string | undefined) {
  const store = useMemo(() => createDiagram(base, projectId), [base, projectId, revision]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
