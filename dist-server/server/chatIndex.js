import { sensitiveName } from "../shared.js";
import { diagramUses } from "./semantics.js";
// References can contain entire expressions, including subscript literals.
// Only project identifier/member paths, never spans, type text or raw IDs.
function identifier(text) {
    if (text.length > 96 || sensitiveName.test(text) || /[\w-]{32}/.test(text))
        return;
    if (/^[#$@_\p{L}][\p{L}\p{N}_$]*(?:(?:\.|\?\.|->|::)[#$@_\p{L}][\p{L}\p{N}_$]*)*$/u.test(text))
        return text;
}
// Labels are display text, not necessarily redacted code. Strip literal
// content before slicing a snippet, even when a match is far down the line.
export function searchableText(text) {
    // Keep the polarity of simple outcomes without forwarding arbitrary strings.
    if (/^return (['"])(?:yes|no|true|false)\1;?$/i.test(text))
        return text;
    const prefix = text.split(/["'`\r\n]|\/\/|\/\*/, 1)[0];
    return (prefix.length < text.length ? prefix + "‹value›" : prefix)
        .replace(/\S+/g, part => /[/\\]/.test(part) ? "‹path›" : part)
        .replace(/(\b(?:let|const|var)\s+[\w$]+)\s*:[^=;]*/g, "$1 ")
        .trim();
}
export function chatText(text) {
    return searchableText(text)
        .replace(/[\w$-]+/g, word => sensitiveName.test(word) || word.length >= 32 ? "‹value›" : word)
        || "‹value›";
}
// Build once per question and section from the same Snapshot as /api/semantic.
// Step IDs alone aren't unique across workflows, traces or sections.
export function chatIndex({ semantic, flows }, alias) {
    if (!semantic)
        return () => undefined;
    const nodes = new Map();
    const symbols = new Map(semantic.symbols.map(s => [s.id, s]));
    const bindings = new Map();
    function binding(id) {
        if (!id)
            return;
        const symbol = symbols.get(id);
        if (!symbol)
            return;
        if (!bindings.has(id)) {
            const name = identifier(symbol.name);
            if (!name || symbol.kind === "script")
                return;
            bindings.set(id, { name, kind: symbol.kind, id: alias() });
        }
        return bindings.get(id);
    }
    function node(flowId, stepId) {
        if (!nodes.has(flowId))
            nodes.set(flowId, new Map());
        const flow = nodes.get(flowId);
        if (!flow.has(stepId))
            flow.set(stepId, {});
        return flow.get(stepId);
    }
    for (const flow of flows) {
        const entry = flow.entryNodeId ?? flow.steps[0]?.id;
        for (const step of flow.steps) {
            const id = step.symbolId ?? (step.id === entry ? flow.ownerSymbolId : undefined);
            const symbol = binding(id);
            if (!symbol)
                continue;
            const facts = node(flow.id, step.id);
            facts.symbol = symbol;
            if (id && step.id === entry) {
                const params = symbols.get(id)?.signature?.parameters;
                if (params?.length)
                    facts.parameters = params.flatMap(p => binding(p.symbolId) ?? []);
            }
        }
    }
    for (const use of diagramUses(flows, semantic.references)) {
        if (!use.workflowId || !use.stepId)
            continue;
        const symbol = binding(use.symbolId), name = identifier(use.name);
        if (!name)
            continue;
        const fact = !symbol ? { name } : name !== symbol.name ? { ...symbol, as: name } : symbol;
        const facts = node(use.workflowId, use.stepId);
        if (use.mode !== "write")
            (facts.reads ??= []).push(fact);
        if (use.mode !== "read")
            (facts.writes ??= []).push(fact);
    }
    return (flowId, stepId) => nodes.get(flowId)?.get(stepId);
}
export function matchFacts(facts, score) {
    if (!facts)
        return 0;
    let best = facts.symbol ? score(facts.symbol.name) : 0;
    for (const list of [facts.parameters, facts.reads, facts.writes]) {
        for (const fact of list ?? [])
            best = Math.max(best, score(fact.name), fact.as ? score(fact.as) : 0);
    }
    return best;
}
export function compactFacts(facts, query) {
    if (!facts)
        return;
    const { symbol, parameters, reads, writes } = facts;
    const cap = 6;
    function relevant(list) {
        if (!list || list.length <= cap)
            return list;
        const needle = query.toLowerCase();
        const match = list.find(f => f.name.toLowerCase() === needle || f.as?.toLowerCase() === needle)
            ?? list.find(f => [f.name, f.as].some(name => name &&
                (needle.includes(name.toLowerCase()) || name.toLowerCase().includes(needle))));
        const kept = list.slice(0, cap);
        if (match && !kept.includes(match))
            kept[cap - 1] = match;
        return kept;
    }
    return { symbol, parameters: relevant(parameters), reads: relevant(reads), writes: relevant(writes),
        moreFacts: [parameters, reads, writes].some(list => list && list.length > cap) || undefined };
}
// Traverse real edges, not array order. Keep both outcomes of an adjacent
// decision even if the match is on just one side of the branch.
export function neighborhood(flow, focus) {
    const centers = focus.length ? focus : flow.steps.slice(0, 1);
    const selected = new Set(centers.slice(0, 48).map(step => step.id));
    const budget = Math.min(48, Math.max(8, selected.size * 6));
    const decisions = new Set(flow.steps.filter(s => s.kind === "decision").map(s => s.id));
    const entry = flow.entryNodeId ?? flow.steps[0]?.id;
    const depth = centers.length > 1 ? 3 : centers[0]?.id === entry ? 2 : 1;
    for (let hop = 0; hop < depth; hop++) {
        const prior = new Set(selected);
        for (const { from, to } of flow.edges) {
            if (selected.size >= budget)
                break;
            if (prior.has(from))
                selected.add(to);
            else if (prior.has(to))
                selected.add(from);
        }
        for (const { from, to } of flow.edges) {
            if (selected.size >= budget)
                break;
            if (selected.has(from) && decisions.has(from))
                selected.add(to);
            if (selected.has(to) && decisions.has(to) && from === entry)
                selected.add(from);
        }
        if (selected.size === prior.size || selected.size >= budget)
            break;
    }
    return flow.steps.filter(s => selected.has(s.id));
}
