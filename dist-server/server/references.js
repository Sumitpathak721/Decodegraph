import { locationKey, sourceTarget } from "../shared.js";
import { diagramUses } from "./semantics.js";
// Resolve within one parsed section. Equal names in different scopes (or
// signatures) never establish a relationship.
function collect(snapshot, selections, result) {
    const index = snapshot.semantic;
    if (!index)
        return;
    const section = snapshot.section ?? "";
    const files = new Map(index.sourceUnits.map(u => [u.id, u.path]));
    const flows = new Map(snapshot.flows.map(f => [f.id, f]));
    const targets = new Set();
    const selected = new Set();
    const key = (flowId, stepId) => locationKey({ section, flowId, stepId });
    for (const { flow, step } of selections) {
        if (step)
            selected.add(key(flow.id, step.id));
        const id = step?.symbolId ?? (!step || step.id === flow.entryNodeId ? flow.ownerSymbolId : undefined);
        if (id)
            targets.add(id);
        if (step?.opens && !step.section) {
            const owner = flows.get(step.opens)?.ownerSymbolId;
            if (owner)
                targets.add(owner);
        }
    }
    const unresolved = new Set();
    const uses = diagramUses(snapshot.flows, index.references);
    for (const ref of uses) {
        if (!ref.workflowId || !ref.stepId || !selected.has(key(ref.workflowId, ref.stepId)))
            continue;
        if (ref.symbolId)
            targets.add(ref.symbolId);
        else
            unresolved.add(ref.name);
    }
    result.unresolved.push(...unresolved);
    if (!targets.size)
        return;
    const projected = new Map();
    const classes = new Map();
    const calls = new Map();
    for (const flow of snapshot.flows) {
        if (flow.kind !== "logic" && flow.kind !== "component")
            continue;
        if (flow.classDiagram && flow.ownerSymbolId)
            classes.set(flow.ownerSymbolId, { section, flowId: flow.id });
        for (const step of flow.steps.slice(0, flow.ownedCount)) {
            const location = { section, flowId: flow.id, stepId: step.id };
            if (step.symbolId && targets.has(step.symbolId)) {
                projected.set(JSON.stringify([step.symbolId, step.source.file, step.source.start]), location);
            }
            if (flow.kind !== "logic" || !step.opens || !step.span)
                continue;
            const id = flows.get(step.opens)?.ownerSymbolId;
            if (id && targets.has(id))
                calls.set(locationKey(location), { id, location, span: step.span });
        }
    }
    const groups = new Map();
    const site = (span, role, location) => ({
        role, file: files.get(span.sourceUnitId), line: span.startLine, location,
        context: location && flows.get(location.flowId)?.name.split(" · ")[0],
    });
    for (const symbol of index.symbols) {
        if (!targets.has(symbol.id))
            continue;
        const sites = symbol.occurrences.map(({ role, source }) => {
            const file = files.get(source.sourceUnitId);
            let location = classes.get(symbol.id) ?? projected.get(JSON.stringify([symbol.id, file, source.start]));
            if (!location) {
                const match = sourceTarget(snapshot.flows, { file, line: source.startLine, start: source.start, end: source.end });
                if (match && match.step.source.start <= source.start && match.step.source.end >= source.end) {
                    location = { section, flowId: match.flow.id, stepId: match.step.id };
                }
            }
            return site(source, role, location);
        });
        groups.set(symbol.id, { section, symbolId: symbol.id, name: symbol.name, kind: symbol.kind, sites });
    }
    // An interface method has no body; link the methods that implement it.
    for (const symbol of index.symbols) {
        for (const base of symbol.overrides ?? []) {
            const { source } = symbol.occurrences.find(o => o.role === "definition") ?? symbol.occurrences[0];
            groups.get(base)?.sites.push(site(source, "implementation", symbol.bodyWorkflowId ? { section, flowId: symbol.bodyWorkflowId } : undefined));
        }
    }
    for (const ref of uses) {
        if (!ref.symbolId)
            continue;
        const group = groups.get(ref.symbolId);
        if (!group)
            continue;
        const location = ref.workflowId && ref.stepId ? { section, flowId: ref.workflowId, stepId: ref.stepId } : undefined;
        const opens = location && calls.get(locationKey(location))?.id === ref.symbolId;
        if (opens)
            calls.delete(locationKey(location));
        group.sites.push(site(ref.reference, ref.call ? "call" : opens ? "inferred call" : ref.mode, location));
    }
    // Some adapters identify a call target but cannot bind the member access.
    for (const { id, span, location } of calls.values()) {
        groups.get(id)?.sites.push(site(span, "inferred call", location));
    }
    for (const id of targets) {
        const group = groups.get(id);
        if (group)
            result.groups.push(group);
    }
}
export async function nodeReferences(reader, locations) {
    const result = { groups: [], unresolved: [], sectionOnly: false };
    const selections = new Map();
    for (const loc of locations) {
        let { snapshot, flow, step } = await reader.resolve(loc.section, loc.flowId, loc.stepId);
        result.sectionOnly ||= !!snapshot.sections;
        if (step?.section && step.section !== loc.section) {
            if (flow.id.startsWith("directory:") || step.id.startsWith("part:"))
                continue;
            snapshot = await reader.read(step.section);
            const target = sourceTarget(snapshot.flows, step.source);
            if (!target || target.step.source.start > step.source.start || target.step.source.end < step.source.end)
                continue;
            ({ flow, step } = target);
        }
        if (!selections.has(snapshot))
            selections.set(snapshot, []);
        selections.get(snapshot).push({ flow, step });
    }
    for (const [snapshot, selected] of selections)
        collect(snapshot, selected, result);
    return result;
}
