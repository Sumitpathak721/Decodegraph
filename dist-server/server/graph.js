import { z } from "zod";
import { locationKey, sourceTarget } from "../shared.js";
import { chatIndex, chatText, matchFacts, searchableText } from "./chatIndex.js";
import { ProjectError } from "./project.js";
export const graphId = z.string().min(1).max(4096);
export const sectionId = z.string().max(4096);
export const location = z.strictObject({ section: sectionId, flowId: graphId, stepId: graphId.optional() });
const target = location.extend({ stepId: graphId });
const symbol = z.union([z.string().trim().min(1).max(4096), location]);
const bySymbol = z.strictObject({ symbol, section: sectionId.optional() });
export const queries = {
    show: bySymbol,
    links: z.strictObject({ from: symbol, to: symbol, section: sectionId.optional() }),
    edges: bySymbol,
    search_nodes: z.strictObject({ section: sectionId, query: z.string().trim().min(1).max(1000) }),
    get_callers: location,
    get_callees: location,
    get_related_workflows: location,
    get_dependency_path: target.extend({ to: graphId }),
    get_source_context: target,
    change_impact: z.strictObject({ section: sectionId.optional() }),
};
export const operation = z.enum(Object.keys(queries));
export function diagrams(snapshot) {
    return [...snapshot.flows, ...snapshot.experiences?.flatMap(item => item.trace ?? []) ?? []];
}
function tokens(text) {
    return text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
}
const stop = new Set("how why when where does what which happens can could would will and with the for this that here into from about show explain please between then are is to in it do of my on be flow step diagram connect relate work use".split(" "));
const singular = (word) => word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word;
export function edgeLabel(flow, label) {
    return label || (flow.kind === "logic" ? "next" : "related");
}
function shortest(starts, ends, children) {
    const previous = new Map(starts.map(id => [id, undefined]));
    for (const id of previous.keys()) {
        if (ends.has(id)) {
            const ids = [];
            for (let key = id; key !== undefined; key = previous.get(key))
                ids.push(key);
            return ids.reverse();
        }
        for (const next of children.get(id) ?? [])
            if (!previous.has(next))
                previous.set(next, id);
    }
    return [];
}
function append(map, key, value) {
    const list = map.get(key);
    if (list)
        list.push(value);
    else
        map.set(key, [value]);
}
export function flowPaths(flow) {
    const children = new Map();
    for (const edge of flow.edges)
        append(children, edge.from, edge.to);
    return (from, to) => shortest(from, new Set(to), children);
}
// One immutable revision per request. Section ids are resolved by the scanner, never as paths.
export function graphReader(load) {
    const memo = new Map();
    function read(section) {
        if (!memo.has(section))
            memo.set(section, load(section));
        return memo.get(section);
    }
    let nextSymbol = 0;
    const indexes = new Map();
    function facts(snapshot) {
        if (!indexes.has(snapshot))
            indexes.set(snapshot, chatIndex(snapshot, () => `v${nextSymbol++}`));
        return indexes.get(snapshot);
    }
    async function resolve(section, flowId, stepId) {
        const snapshot = await read(section);
        const flow = diagrams(snapshot).find(f => f.id === flowId);
        if (!flow)
            throw new ProjectError(404, "Unknown flow.");
        const step = stepId ? flow.steps.find(s => s.id === stepId) : undefined;
        if (stepId && !step)
            throw new ProjectError(404, "Unknown step.");
        return { snapshot, flow, step };
    }
    function hit(section, flow, step, relation) {
        return { section, flowId: flow.id, name: flow.name, kind: flow.kind, stepId: step.id, source: step.source,
            label: step.label.slice(0, 320), relation, targetSection: step.section,
            inferred: flow.kind === "journey" || flow.id.startsWith("ipc:") || step.kind === "unknown" };
    }
    async function scope(section) {
        const snapshots = await Promise.all(section ? [read(section), read("")] : [read("")]);
        return snapshots.flatMap(snapshot => diagrams(snapshot).map(flow => ({ section: snapshot.section ?? "", flow, snapshot })));
    }
    async function identify(ref, section = "") {
        if (typeof ref !== "string") {
            const { flow, step } = await resolve(ref.section, ref.flowId, ref.stepId);
            return { section: ref.section, flow, step };
        }
        const candidates = await scope(section);
        const needle = ref.replace(/\(\)$/, "").toLowerCase();
        const exact = (s) => s.toLowerCase() === needle;
        const named = candidates.filter(({ flow }) => flow.id === ref);
        const match = (flow) => flow.name.split(" · ")[0];
        const ranks = [
            named,
            candidates.filter(({ flow }) => exact(flow.name) || (flow.kind === "logic" && exact(match(flow)))),
            candidates.filter(({ flow }) => flow.kind === "logic" && exact(match(flow).split(/::|\./).at(-1))),
            candidates.filter(({ flow }) => flow.kind !== "journey" && exact(match(flow))),
        ];
        for (const rank of ranks) {
            if (rank.length === 1)
                return rank[0];
            if (rank.length)
                throw new ProjectError(409, "Ambiguous symbol. Use the section, flowId and optional stepId from search_nodes.");
        }
        const matches = [];
        for (const entry of candidates)
            for (const step of entry.flow.steps) {
                if (step.id === ref || exact(step.label))
                    matches.push({ ...entry, step });
            }
        if (!matches.length)
            throw new ProjectError(404, "Symbol not found in this section. Try search_nodes.");
        // A route may appear on a trace and on both component diagrams. Keep
        // all occurrences as path endpoints, but don't conflate overloads.
        const declarations = new Set(matches.map(({ section, step }) => {
            const { file, start, end } = step.source;
            return JSON.stringify([section, step.id, file, start, end, step.opens, step.section]);
        }));
        if (declarations.size > 1)
            throw new ProjectError(409, "Ambiguous step. Use its section, flowId and stepId.");
        return { ...matches[0], copies: matches };
    }
    async function show(ref, section = "") {
        const origin = await identify(ref, section);
        const { step } = origin;
        const target = step?.section ?? origin.section;
        if (step?.opens) {
            const flow = diagrams(await read(target)).find(f => f.id === step.opens);
            if (flow)
                return { section: target, flow };
        }
        if (step?.section) {
            const result = sourceTarget((await read(target)).flows, step.source);
            if (result && result.step.source.start <= step.source.start && result.step.source.end >= step.source.end) {
                return { section: target, flow: result.flow };
            }
        }
        return { section: origin.section, flow: origin.flow };
    }
    // Keep step identity scoped to the diagram: a trace can reuse a component's
    // Step object. Only follow indexed links, never equate two similar names.
    let currentIndex;
    function buildIndex(snapshots) {
        const vertices = new Map();
        const outgoing = new Map(), arcs = [];
        const longLabels = new Map();
        const bySection = new Map(snapshots.map(s => [s.section ?? "", s]));
        const flows = snapshots.flatMap(s => diagrams(s).map(flow => ({ section: s.section ?? "", flow })));
        const entries = new Map();
        const byEntry = new Map();
        const bySource = new Map();
        const key = (section, flowId, stepId) => locationKey({ section, flowId, stepId });
        for (const { section, flow } of flows) {
            for (const step of flow.steps) {
                const node = hit(section, flow, step);
                if (step.label.length > node.label.length)
                    longLabels.set(node, step.label);
                vertices.set(locationKey(node), node);
                if (step === flow.steps[0]) {
                    entries.set(key(section, flow.id), node);
                    byEntry.set(node, flow);
                }
            }
        }
        function connect(from, to, label) {
            if (!from || !to)
                return;
            const arc = { from, to, label };
            arcs.push(arc);
            append(bySource, from, arc);
            append(outgoing, locationKey(from), locationKey(to));
        }
        for (const { section, flow } of flows) {
            const at = (id) => vertices.get(key(section, flow.id, id));
            const targets = new Map();
            for (const step of flow.steps) {
                const dest = step.section ?? section;
                let child = step.opens ? entries.get(key(dest, step.opens)) : undefined;
                if (!child && step.section && bySection.has(dest) && flow.id.startsWith("command:")) {
                    const found = sourceTarget(bySection.get(dest).flows, step.source);
                    if (found && found.step.source.start <= step.source.start && found.step.source.end >= step.source.end) {
                        child = vertices.get(key(dest, found.flow.id, found.step.id));
                    }
                }
                if (!child)
                    continue;
                targets.set(step.id, child);
                connect(at(step.id), child, flow.kind === "logic" && child.kind === "logic" ? "inferred call" : "implementation");
            }
            for (const e of flow.edges) {
                connect(at(e.from), at(e.to), edgeLabel(flow, e.label));
                // Nested calls can have a declaration edge without a unique call site.
                if (flow.kind === "component" && e.label === "calls") {
                    const a = targets.get(e.from), b = targets.get(e.to);
                    if (a?.kind === "logic" && b?.kind === "logic" &&
                        !byEntry.get(a)?.steps.some(s => s.opens === b.flowId)) {
                        connect(a, b, "function-level call");
                    }
                }
            }
        }
        return { vertices, outgoing, arcs, bySource, byEntry, longLabels, bySection };
    }
    async function index(...sections) {
        const ids = [...new Set(["", ...memo.keys(), ...sections])].sort();
        const key = JSON.stringify(ids);
        if (currentIndex?.key !== key)
            currentIndex = { key, graph: buildIndex(await Promise.all(ids.map(read))) };
        return currentIndex.graph;
    }
    const entryKey = ({ section, flow, step }) => locationKey({ section, flowId: flow.id, stepId: (step ?? flow.steps[0])?.id });
    async function links(from, to, section = "") {
        const a = await identify(from, section), b = await identify(to, section);
        const graph = await index(a.section, b.section);
        const ids = shortest((a.copies ?? [a]).map(entryKey), new Set((b.copies ?? [b]).map(entryKey)), graph.outgoing);
        const path = ids.map(id => graph.vertices.get(id));
        const edges = path.slice(1).map((node, i) => graph.bySource.get(path[i]).find(e => e.to === node));
        return { path, edges };
    }
    async function edges(ref, section = "") {
        const target = await identify(ref, section);
        const graph = await index(target.section, target.step?.section ?? "");
        const copies = new Set((target.copies ?? [target]).map(entryKey));
        const matches = (node) => target.step ? copies.has(locationKey(node))
            : node.section === target.section && node.flowId === target.flow.id;
        const incoming = [], outgoing = [];
        for (const arc of graph.arcs) {
            const from = matches(arc.from), to = matches(arc.to);
            if (!target.step && from && to)
                continue;
            if (from)
                outgoing.push(arc);
            if (to)
                incoming.push(arc);
        }
        return { incoming, outgoing };
    }
    async function grep(section, query, target) {
        const needle = query.trim().toLowerCase();
        if (!needle)
            return { nodes: [], edges: [], partial: false };
        const graph = await index(section);
        let partial = false;
        function score(text, file) {
            // Generated titles often include " · source/file.ts" for disambiguation.
            if (file && text.includes(file))
                text = text.replaceAll(file, " ").trim().replace(/^· | ·$/g, "");
            const label = searchableText(text).toLowerCase();
            return label === needle ? 3 : label.startsWith(needle) ? 2 : label.includes(needle) ? 1 : 0;
        }
        function best(items, limit, rank) {
            // Bound memory even for broad queries, without dropping later exact hits.
            const buckets = [[], [], []];
            let count = 0;
            for (const item of items) {
                const value = rank(item);
                if (!value)
                    continue;
                const bucket = buckets[3 - value];
                if (bucket.length < limit)
                    bucket.push(item);
                if (++count > limit)
                    partial = true;
            }
            return buckets.flat().slice(0, limit);
        }
        const nodes = target === "edges" ? [] : best(graph.vertices.values(), 12, node => {
            // Represent a matching flow once, at its entry, not at every statement.
            const name = graph.byEntry.has(node) ? score(node.name, node.source.file) : 0;
            const symbols = facts(graph.bySection.get(node.section))(node.flowId, node.stepId);
            return Math.max(name, matchFacts(symbols, score), score(graph.longLabels.get(node) ?? node.label, node.source.file));
        }).map(node => {
            const text = searchableText(graph.longLabels.get(node) ?? node.label);
            const at = text.toLowerCase().indexOf(needle);
            if (at < 0 || at + needle.length <= 180)
                return node;
            const start = Math.max(0, at - 16);
            return { ...node, label: `…${text.slice(start, start + 179)}` };
        });
        const edges = target === "nodes" ? [] : best(graph.arcs, 8, edge => score(edge.label));
        return { nodes, edges, partial };
    }
    async function search(section, query, strongest = false) {
        const words = [...new Set(tokens(query).filter(w => w.length > 1 && !stop.has(w)).map(singular))]
            .filter(w => !stop.has(w)).slice(0, 16);
        if (!words.length && strongest)
            return [];
        if (!words.length)
            words.push(query.trim().toLowerCase());
        const question = query.toLowerCase();
        const score = (text) => {
            const normalized = tokens(text).map(singular).join(" ");
            const parts = normalized.split(" ");
            return words.reduce((sum, w) => sum + (parts.includes(w) ? 1 : w.length >= 4 && normalized.includes(w) ? .5 : 0), 0)
                + (words.length > 1 && normalized.includes(words.join(" ")) ? 2 : 0)
                + (strongest && /[.:]|->/.test(text) && question.includes(text.toLowerCase()) ? 2 : 0);
        };
        const ranked = [];
        for (const { section: id, flow, snapshot } of await scope(section)) {
            const name = score(strongest ? flow.name.split(" · ")[0] : flow.name);
            const lookup = strongest ? facts(snapshot) : undefined;
            let best = 0, selected;
            for (const step of flow.steps) {
                // A declaration's name often repeats in its label. Give a resolved
                // use under a different spelling enough weight to surface alongside it.
                const value = lookup
                    ? Math.max(name * 4 + score(chatText(step.label)) * 3, matchFacts(lookup(flow.id, step.id), score) * 6)
                    : name * 4 + score(step.label) * 3 + score(step.source.file);
                if (value > best) {
                    best = value;
                    selected = step;
                }
            }
            // Dependency maps list many filenames, so they match most words without
            // explaining any behavior. Prefer traces and methods as evidence.
            const weight = strongest && flow.kind !== "journey" && flow.kind !== "logic" ? .5 : 1;
            if (selected)
                ranked.push({ score: best * weight + (name && flow.kind === "journey" ? 2 : 0), result: hit(id, flow, selected) });
        }
        if (strongest && (!ranked.length || /\b(?:edge|branch|link|connection)s?\b/i.test(query))) {
            for (const edge of (await index(section)).arcs) {
                const value = score(chatText(edge.label));
                if (value)
                    ranked.push({ score: value * 4, result: edge.from, edge });
            }
        }
        ranked.sort((a, b) => b.score - a.score);
        if (!strongest)
            return ranked.slice(0, 24).map(r => r.result);
        // A question can name several features. After the best match, add the best
        // flow for each word that the chosen names don't cover yet.
        const named = (name) => { const parts = tokens(name).map(singular); return words.filter(w => parts.includes(w)); };
        const top = ranked.slice(0, 1);
        const covered = new Set(top.flatMap(r => named(r.result.name)));
        for (const entry of ranked.slice(1)) {
            if (top.length === 4 || covered.size === words.length)
                break;
            const { kind, name } = entry.result;
            if (entry.score < ranked[0].score * .3)
                break;
            if (kind !== "journey" && kind !== "logic")
                continue;
            const fresh = named(name).filter(w => !covered.has(w));
            if (!fresh.length)
                continue;
            top.push(entry);
            fresh.forEach(w => covered.add(w));
        }
        const close = ranked.slice(0, 24).filter(r => r.score >= ranked[0].score * .65 && !top.includes(r));
        return [...top, ...close].flatMap(r => r.edge
            ? [{ ...r.edge.from, relation: `from: ${chatText(r.edge.label).slice(0, 80)}` },
                { ...r.edge.to, relation: `to: ${chatText(r.edge.label).slice(0, 80)}` }]
            : [{ ...r.result, relation: top.includes(r) ? "topic" : undefined }]);
    }
    async function query(name, input) {
        const args = queries[name].parse(input);
        if ("query" in args)
            return search(args.section, args.query);
        const { section, flowId } = args;
        const { flow, step } = await resolve(section, flowId, "stepId" in args ? args.stepId : undefined);
        if ("to" in args && typeof args.to === "string" && step) {
            if (!flow.steps.some(s => s.id === args.to))
                throw new ProjectError(404, "Unknown destination.");
            if (flow.kind === "logic")
                throw new ProjectError(400, "Choose a dependency or trace diagram.");
            const ids = flowPaths(flow)([step.id], [args.to]);
            if (ids.length > 64)
                throw new ProjectError(413, "Choose a shorter path.");
            return ids.map(id => hit(section, flow, flow.steps.find(s => s.id === id)));
        }
        if (name === "get_source_context" && step) {
            const index = flow.steps.indexOf(step);
            return flow.steps.slice(Math.max(0, index - 2), index + 3).map(s => hit(section, flow, s, s === step ? "selected" : "nearby"));
        }
        const results = [];
        const targets = step ? [step] : flow.steps;
        const sites = new Map();
        for (const target of targets) {
            if (!sites.has(target.source.file))
                sites.set(target.source.file, []);
            sites.get(target.source.file).push(target);
        }
        const callee = flow.kind === "logic" ? flowId : step?.opens ?? flowId;
        const all = await scope(section);
        for (const { section: id, flow: other } of all) {
            if (name === "get_related_workflows" && other.kind === "journey" && (other.id !== flowId || id !== section)) {
                const match = other.steps.find(s => [s.source, ...s.members ?? []].some(site => sites.get(site.file)?.some(t => (t.source.start <= site.start && site.end <= t.source.end) ||
                    (site.start <= t.source.start && t.source.end <= site.end))));
                if (match)
                    results.push(hit(id, other, match, "shared source"));
            }
            if (id !== section || other.kind !== "logic")
                continue;
            if (name === "get_callers") {
                for (const s of other.steps)
                    if (s.opens === callee)
                        results.push(hit(id, other, s, "calls"));
            }
            else if (name === "get_callees" && other.steps.length && targets.some(t => t.opens === other.id) &&
                (flow.kind === "logic" || step))
                results.push(hit(id, other, other.steps[0], flow.kind === "logic" ? "calls" : "implementation"));
            if (results.length >= 24)
                break;
        }
        // A statement with nested calls cannot have a unique `opens`. Use the
        // declaration graph as additional function-level evidence, not a guessed call site.
        if (flow.kind === "logic" && (name === "get_callers" || name === "get_callees")) {
            const incoming = name === "get_callers";
            const logic = new Map(all.filter(x => x.section === section && x.flow.kind === "logic").map(x => [x.flow.id, x.flow]));
            const found = new Set(results.map(r => r.flowId));
            for (const item of all) {
                if (item.section !== section || item.flow.kind !== "component" || results.length >= 24)
                    continue;
                const targets = new Map(item.flow.steps.map(s => [s.id, s.opens]));
                for (const edge of item.flow.edges) {
                    if (edge.label !== "calls" || targets.get(incoming ? edge.to : edge.from) !== flowId)
                        continue;
                    const other = targets.get(incoming ? edge.from : edge.to);
                    const related = other && logic.get(other);
                    if (!related || found.has(related.id) || !related.steps.length)
                        continue;
                    found.add(related.id);
                    results.push(hit(section, related, related.steps[0], "function-level call"));
                    if (results.length === 24)
                        break;
                }
            }
        }
        if (step && flow.kind !== "logic" && (name === "get_callers" || name === "get_callees")) {
            const incoming = name === "get_callers";
            for (const edge of flow.edges) {
                if ((incoming ? edge.to : edge.from) !== step.id)
                    continue;
                const related = flow.steps.find(s => s.id === (incoming ? edge.from : edge.to));
                if (related)
                    results.push(hit(section, flow, related, edge.label ?? (incoming ? "incoming" : "outgoing")));
                if (results.length >= 24)
                    break;
            }
        }
        return results.slice(0, 24);
    }
    async function impact(section) {
        const overview = await read("");
        const changes = overview.sourceChanges;
        if (!changes)
            return { base: "", files: [], changed: [], callers: [], userActions: [], partial: false };
        const ranges = new Map(changes.files);
        const added = new Set(changes.addedFiles ?? []);
        const files = [...new Set([...ranges.keys(), ...added])];
        const touched = (step) => {
            if (!step.source.file)
                return false;
            if (added.has(step.source.file))
                return true;
            const list = ranges.get(step.source.file);
            return !!list?.some(([start, end]) => step.source.start < end && start < step.source.end);
        };
        const sections = section !== undefined ? [section]
            : overview.sections ? changes.sections.slice(0, 6) : [""];
        let partial = section === undefined && !!overview.sections && changes.sections.length > 6;
        const changed = [], callers = [], userActions = [];
        const seenChanged = new Set(), seenCallers = new Set(), seenActions = new Set();
        const changedFlows = new Set(), callerFlows = new Set();
        for (const sec of sections) {
            const snap = await read(sec);
            for (const flow of snap.flows) {
                if (flow.kind !== "logic")
                    continue;
                const owned = flow.ownedCount === undefined ? flow.steps : flow.steps.slice(0, flow.ownedCount);
                const step = owned.find(touched);
                if (!step)
                    continue;
                const key = locationKey({ section: sec, flowId: flow.id });
                if (seenChanged.has(key))
                    continue;
                seenChanged.add(key);
                changedFlows.add(flow.id);
                if (changed.length < 24)
                    changed.push(hit(sec, flow, step, added.has(step.source.file) ? "added" : "modified"));
                else
                    partial = true;
                for (const caller of await query("get_callers", { section: sec, flowId: flow.id })) {
                    const ckey = locationKey(caller);
                    if (seenCallers.has(ckey) || changedFlows.has(caller.flowId))
                        continue;
                    seenCallers.add(ckey);
                    callerFlows.add(caller.flowId);
                    if (callers.length < 24)
                        callers.push(caller);
                    else
                        partial = true;
                }
            }
        }
        const affected = new Set([...changedFlows, ...callerFlows]);
        const traceSections = new Set(["", ...sections]);
        for (const sec of traceSections) {
            const snap = await read(sec);
            for (const flow of diagrams(snap)) {
                if (!flow.id.startsWith("command:") && flow.kind !== "journey")
                    continue;
                const step = flow.steps.find(s => touched(s) || (s.opens && affected.has(s.opens)));
                if (!step)
                    continue;
                const key = locationKey({ section: sec, flowId: flow.id });
                if (seenActions.has(key))
                    continue;
                seenActions.add(key);
                if (userActions.length < 24)
                    userActions.push(hit(sec, flow, step, "affected"));
                else
                    partial = true;
            }
        }
        return { base: changes.base, files, changed, callers, userActions, partial };
    }
    return { read, resolve, query, search, grep, hit, show, links, edges, facts, impact };
}
