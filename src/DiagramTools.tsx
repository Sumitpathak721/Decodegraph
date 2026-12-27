import { Redo2, RotateCcw, Trash2, Undo2 } from "lucide-react";
import type { useDiagram } from "./diagram.js";
import type { Selection } from "./Graph.js";
import "./diagram-tools.css";

type Props = {
  diagram: ReturnType<typeof useDiagram>;
  selection?: Selection;
  select: (item?: Selection) => void;
  remove: (item: Selection) => void;
  disabled: boolean;
};

export function DiagramTools({ diagram, selection, select, remove, disabled }: Props) {
  const { flow, warning, canUndo, canRedo } = diagram;
  if (!flow) return null;

  return <div className="toolbar diagram-tools" role="group" aria-label="Diagram tools">
    <button type="button" disabled={disabled || !selection} aria-label="Delete selected"
      title="Delete the selected node and its edges, or the selected edge" onClick={() => selection && remove(selection)}>
      <Trash2 size={15}/><span>Delete selected</span></button>
    <button type="button" disabled={disabled || !canUndo} aria-label="Undo diagram edit"
      title="Undo the last diagram edit" onClick={() => { diagram.undo(); select(); }}>
      <Undo2 size={15}/><span>Undo</span></button>
    <button type="button" disabled={disabled || !canRedo} aria-label="Redo diagram edit"
      title="Redo the last undone diagram edit" onClick={() => { diagram.redo(); select(); }}>
      <Redo2 size={15}/><span>Redo</span></button>
    <button type="button" disabled={disabled || (!canUndo && !canRedo && !warning)} aria-label="Reset diagram"
      title="Restore the original nodes and edges for this flow" onClick={() => {
        if (confirm("Discard all local diagram edits for this flow? This cannot be undone. Source changes are unaffected.")) {
          diagram.reset();
          select();
        }
      }}><RotateCcw size={15}/><span>Reset diagram</span></button>
    <small title="Diagram edits stay in this browser and never change source code.">Local only · excluded from Sync</small>
    {warning && <div role="alert">{warning}</div>}
  </div>;
}
