import type { Connection, Edit, Field, Step } from "../shared.js";

export type Draft = ReadonlyMap<string, string>;

export function updateDraft(previous: Draft, field: Field, value: string): Draft {
  if ((previous.get(field.id) ?? field.value) === value) return previous;
  const next = new Map(previous);
  if (value === field.value) next.delete(field.id);
  else next.set(field.id, value);
  return next;
}

export function editsFor(draft: Draft): Edit[] {
  return Array.from(draft, ([id, value]) => ({ id, value }));
}

export function isModified(item: Step | Connection, draft: Draft): boolean {
  if ("fields" in item) return item.fields.some(id => draft.has(id))
    || (item.callEdit !== undefined && draft.has(item.callEdit))
    || (item.insertCall !== undefined && draft.has(item.insertCall));
  return item.field !== undefined && draft.has(item.field);
}

export function visibleLabel(edge: Connection, draft: Draft): string {
  const label = edge.label ?? "";
  if (edge.field !== undefined && draft.get(edge.field) === "true") {
    if (label === "Yes") return "No";
    if (label === "No") return "Yes";
  }
  return label;
}
