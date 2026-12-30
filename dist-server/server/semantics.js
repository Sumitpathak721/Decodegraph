import { createHash } from "node:crypto";
import { semanticVersion } from "../shared.js";
import { projectClassMembers, projectDeclaredTypes } from "./projections.js";
import { typeInfo } from "./symbolType.js";
const types = new Set(["class", "struct", "union", "interface", "enum"]);
const callable = new Set(["method", "constructor", "function", "lambda", "script"]);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const idFor = (prefix, ...key) => `${prefix}:${digest(JSON.stringify(key)).slice(0, 24)}`;
export const sourceUnitId = (file) => idFor("file", file);
export const configuredId = (configuration, index, id) => idFor("module", "cmake", configuration, index, id);
const siteKey = (s) => JSON.stringify([s.file, s.start, s.end]);
// Adapters emit plain offsets/IDs while their trees are live. Resolve uses
// only after all declarations in this snapshot have been collected.
export class SemanticBuilder {
    files;
    units = new Map();
    modules = new Map();
    memberships = new Set();
    scopes = new Map();
    symbols = new Map();
    bindings = new Map();
    lines = new Map();
    pending = [];
    deferred = [];
    bodies = new Map();
    imports = new Map();
    receivers = new Map();
    bases = new Map();
    constructor(files, languageOf, overview = false) {
        this.files = files;
        for (const [path, text] of files) {
            const language = languageOf(path);
            const contentHash = overview && text.startsWith("\0xml:") ? text.slice(5) : digest(text);
            this.units.set(path, { id: sourceUnitId(path), path, language, contentHash,
                coverage: overview ? "deferred" : "structure" });
            if (!overview)
                this.module(path, path, "module");
        }
    }
    file(file) { return this.files.get(file); }
    syntax(file) { this.units.get(file).coverage = "syntax"; }
    defer(work) { this.deferred.push(work); }
    kind(symbolId) { return this.symbols.get(symbolId).kind; }
    module(file, name, kind, parentId) {
        const unit = this.units.get(file);
        const id = idFor("module", kind === "target" ? file : unit.language, kind, parentId, name);
        if (!this.modules.has(id))
            this.modules.set(id, { id, name, kind, ...(parentId && { parentId }), sourceUnitIds: [] });
        this.addMember(id, unit);
        return id;
    }
    addMember(id, unit) {
        const key = `${id}:${unit.id}`;
        if (!this.memberships.has(key)) {
            this.memberships.add(key);
            this.modules.get(id).sourceUnitIds.push(unit.id);
        }
    }
    target(site, name, paths, manifest = site.file) {
        const id = this.module(manifest, name, "target");
        const module = this.modules.get(id);
        for (const path of paths) {
            const unit = this.units.get(path);
            if (unit)
                this.addMember(id, unit);
        }
        const symbolId = this.declare({ ...site, name, kind: "target", scopeId: this.root(manifest), key: name });
        module.build = { system: this.units.get(site.file).language === "cmake" ? "cmake" : "msbuild",
            origin: "declared", symbolId };
        return symbolId;
    }
    global(file) {
        const id = `global:${this.units.get(file).language}`;
        if (!this.scopes.has(id))
            this.scopes.set(id, { id, kind: "global", name: "global", parentScopeId: null });
        return id;
    }
    root(file) {
        const id = `scope:${this.units.get(file).id}`;
        if (!this.scopes.has(id))
            this.scopes.set(id, { id, kind: "module", name: file, parentScopeId: this.global(file) });
        return id;
    }
    scope(ownerSymbolId) {
        const id = `scope:${ownerSymbolId}`;
        if (!this.scopes.has(id)) {
            const { name, kind, scopeId } = this.symbols.get(ownerSymbolId);
            this.scopes.set(id, { id, name, kind, ownerSymbolId, parentScopeId: scopeId });
        }
        return id;
    }
    // Go receiver methods can precede their type, even across files. Reserve
    // the scope by package and name without inventing a declaration.
    receiverScope(parentScopeId, name, ownerSymbolId) {
        const id = idFor("receiver", parentScopeId, name);
        if (ownerSymbolId) {
            this.receivers.set(ownerSymbolId, id);
            this.scopes.set(id, { id, name, parentScopeId, ownerSymbolId, kind: this.kind(ownerSymbolId) });
        }
        else if (!this.scopes.has(id)) {
            this.scopes.set(id, { id, name, parentScopeId, kind: "type" });
        }
        return id;
    }
    block(parentScopeId, file, start) {
        const id = idFor("block", parentScopeId, file, start);
        if (!this.scopes.has(id))
            this.scopes.set(id, { id, name: "block", kind: "block", parentScopeId });
        return id;
    }
    span({ file, start, end }) {
        if (!this.lines.has(file)) {
            const lines = [0];
            for (const match of this.file(file).matchAll(/\r\n?|\n/g))
                lines.push(match.index + match[0].length);
            this.lines.set(file, lines);
        }
        const starts = this.lines.get(file);
        function lineAt(offset) {
            let low = 0, high = starts.length;
            while (low + 1 < high) {
                const mid = (low + high) >>> 1;
                if (starts[mid] <= offset)
                    low = mid;
                else
                    high = mid;
            }
            return low + 1;
        }
        return { sourceUnitId: this.units.get(file).id, start, end, startLine: lineAt(start), endLine: lineAt(end) };
    }
    declare(decl) {
        const { scopeId, kind, name, file, start, role = "declaration" } = decl;
        const names = this.bindings.get(scopeId) ?? new Map();
        const siblings = names.get(name) ?? [];
        const language = this.units.get(file).language;
        const cpp = language === "cpp";
        // A C++ forward declaration can use a different class-key than its definition.
        const identity = cpp && kind === "struct" ? "class" : kind;
        let id = idFor("sym", scopeId, identity, decl.key ?? [file, name, siblings.length]);
        let symbol = this.symbols.get(id);
        if (cpp && symbol && role === "definition" && (callable.has(kind) || types.has(kind))
            && symbol.occurrences.some(o => o.role === "definition")) {
            // Multiple build targets can contain independent definitions of the
            // same qualified signature. Each body needs its own locals and workflow.
            id = idFor("sym", id, file, start);
            symbol = undefined;
        }
        if (!symbol) {
            symbol = { id, scopeId, name, kind, occurrences: [] };
            this.symbols.set(id, symbol);
            this.bindings.set(scopeId, names);
            names.set(name, siblings);
            siblings.push(symbol);
        }
        if (role === "definition" && symbol.kind !== kind) {
            symbol.kind = kind;
            const owned = this.scopes.get(`scope:${id}`);
            if (owned)
                owned.kind = kind;
        }
        const source = this.span(decl);
        const last = symbol.occurrences.at(-1);
        if (!last || last.role !== role || last.source.sourceUnitId !== source.sourceUnitId
            || last.source.start !== start || last.source.end !== decl.end)
            symbol.occurrences.push({ role, source });
        if (decl.type && (!symbol.type || role === "definition"))
            symbol.type = typeInfo(decl.type, language);
        if (callable.has(kind) || decl.returnType) {
            symbol.signature ??= { parameters: [] };
            if (decl.returnType && (!symbol.signature.returnType || role === "definition")) {
                symbol.signature.returnType = typeInfo(decl.returnType, language);
            }
        }
        if (decl.workflowId)
            symbol.bodyWorkflowId = decl.workflowId;
        if (decl.decorators?.length)
            symbol.decorators = decl.decorators;
        if (callable.has(kind) || kind === "property")
            this.bodies.set(siteKey(decl), id);
        return id;
    }
    parameters(callableId, ids) {
        const symbol = this.symbols.get(callableId);
        (symbol.signature ??= { parameters: [] }).parameters = ids.map(symbolId => ({ symbolId }));
    }
    find(scopeId, name, definitionFile) {
        const options = this.bindings.get(scopeId)?.get(name);
        if (options?.length === 1)
            return options[0].id;
        if (!definitionFile || !options?.every(s => types.has(s.kind)))
            return;
        const unit = this.units.get(definitionFile);
        const local = options.filter(s => s.occurrences.some(o => o.role === "definition" && o.source.sourceUnitId === unit.id));
        return local.length === 1 ? local[0].id : undefined;
    }
    access(use) {
        if (use.start >= 0 && use.end > use.start && use.end <= this.file(use.file).length)
            this.pending.push(use);
    }
    importPackage(file, pkg, name) {
        const entry = this.imports.get(file) ?? { exact: new Map(), wildcards: new Set() };
        this.imports.set(file, entry);
        if (name)
            entry.exact.set(name, pkg);
        else
            entry.wildcards.add(pkg);
    }
    resolve(use) {
        if (use.symbolId)
            return this.symbols.get(use.symbolId)?.id;
        if (!use.lookup)
            return;
        const member = use.via && this.receiverMember(use, use.via, use.lookup);
        // A case label names an enum value first, otherwise a constant in scope.
        if (member || (use.via && use.member))
            return member || undefined;
        return this.lookup(use, use.lookup) ?? (use.member || use.call ? undefined : this.importedType(use.file, use.lookup));
    }
    // Searches the scopes visible from a use. Members search only the nearest class scope.
    lookup(use, name) {
        const unit = this.units.get(use.file);
        let scope = this.scopes.get(use.scopeId);
        while (scope) {
            const isClass = types.has(scope.kind);
            if (use.member ? isClass : !(isClass && unit.language === "python")) {
                const choices = this.bindings.get(scope.id)?.get(name);
                if (choices) {
                    const eligible = choices.filter(s => (!use.call || callable.has(s.kind)) && (s.kind !== "local"
                        || unit.language === "python" || s.occurrences.some(o => o.source.sourceUnitId === unit.id && o.source.start <= use.start)));
                    if (eligible.length)
                        return eligible.length === 1 ? eligible[0].id : undefined;
                }
                if (use.member)
                    return;
            }
            scope = scope.parentScopeId ? this.scopes.get(scope.parentScopeId) : undefined;
        }
    }
    // `receiver.name()` binds through the receiver's declared class, so a same-named
    // method elsewhere never matches. Unknown or generic types stay unresolved.
    receiverMember(use, receiver, name) {
        const scoped = { ...use, member: false, call: undefined };
        const holder = this.lookup(scoped, receiver);
        const symbol = holder ? this.symbols.get(holder) : undefined;
        let type = symbol?.type;
        while (type && ["pointer", "nullable", "reference"].includes(type.normalized))
            type = type.arguments?.[0];
        // `Status.ACTIVE` and `Price.compute()` name the type itself, possibly through an import.
        const owner = !symbol || symbol.kind === "import" || types.has(symbol.kind) ? this.typeNamed(scoped, receiver)
            : type && this.typeNamed(scoped, type.normalized === "generic" ? type.name : type.sourceText);
        return owner && this.memberOf(owner, name, use.call);
    }
    typeNamed(use, text) {
        const name = text.replace(/^(?:(?:const|volatile|struct|class|enum)\s+)+/, "").replace(/<.*$/s, "").trim();
        if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name))
            return;
        const id = this.lookup(use, name);
        return id && types.has(this.kind(id)) ? id : this.importedType(use.file, name);
    }
    memberScope(typeId) { return this.receivers.get(typeId) ?? `scope:${typeId}`; }
    // The nearest declaration wins; only then look through its supertypes.
    memberOf(owner, name, call, seen = new Set()) {
        if (seen.has(owner))
            return;
        seen.add(owner);
        const all = this.bindings.get(this.memberScope(owner))?.get(name) ?? [];
        const data = all.filter(s => !callable.has(s.kind));
        const choices = call || !data.length ? all.filter(s => callable.has(s.kind)) : data;
        if (choices.length)
            return choices.length === 1 ? choices[0].id : undefined;
        const field = call && this.lombokField(owner, name);
        if (field)
            return field;
        for (const base of this.supertypes(owner)) {
            const id = this.memberOf(base, name, call, seen);
            if (id)
                return id;
        }
    }
    // Lombok accessors have no source; the field is their only declaration.
    lombokField(owner, accessor) {
        const [, prefix, name] = /^(get|is|set)(\p{Lu}.*)$/u.exec(accessor) ?? [];
        if (!name)
            return;
        const field = this.bindings.get(this.memberScope(owner))?.get(name[0].toLowerCase() + name.slice(1))?.find(s => s.kind === "field");
        const annotations = prefix === "set" ? /^(?:lombok\.)?(?:Setter|Data)$/ : /^(?:lombok\.)?(?:Getter|Data|Value)$/;
        if ([field, this.symbols.get(owner)].some(s => s?.decorators?.some(d => annotations.test(d))))
            return field?.id;
    }
    // Pass a resolved ID, or a name to look up once every file is declared.
    inherit(typeId, base) {
        if (!this.bases.has(typeId))
            this.bases.set(typeId, []);
        this.bases.get(typeId).push(base);
    }
    supertypes(typeId) {
        const { scopeId } = this.symbols.get(typeId);
        return (this.bases.get(typeId) ?? []).flatMap(base => {
            const id = "id" in base ? base.id : this.typeNamed({ file: base.file, scopeId, start: Infinity }, base.name);
            return id && id !== typeId ? [id] : [];
        });
    }
    // Match inherited methods by name and arity, then by parameter types when overloaded.
    linkOverrides() {
        const arity = (s) => s.signature?.parameters.length ?? 0;
        const shape = (s) => JSON.stringify(s.signature?.parameters.map(p => this.symbols.get(p.symbolId)?.type?.sourceText));
        const methods = (typeId, name, count) => (this.bindings.get(this.memberScope(typeId))?.get(name) ?? [])
            .filter(s => s.kind === "method" && arity(s) === count);
        for (const typeId of this.bases.keys()) {
            const ancestors = new Set(this.supertypes(typeId));
            for (const id of ancestors)
                for (const base of this.supertypes(id))
                    ancestors.add(base);
            ancestors.delete(typeId);
            for (const [name, symbols] of this.bindings.get(this.memberScope(typeId)) ?? []) {
                for (const method of symbols) {
                    if (method.kind !== "method")
                        continue;
                    const siblings = methods(typeId, name, arity(method));
                    for (const ancestor of ancestors) {
                        let matches = methods(ancestor, name, arity(method));
                        if (siblings.length > 1 || matches.length > 1)
                            matches = matches.filter(s => shape(s) === shape(method));
                        if (matches.length === 1)
                            (method.overrides ??= []).push(matches[0].id);
                    }
                }
            }
        }
    }
    importedType(file, typeName) {
        const entry = this.imports.get(file);
        if (!entry)
            return;
        const global = this.global(file);
        const inPackage = (pkg) => {
            const pkgs = this.bindings.get(global)?.get(pkg);
            if (pkgs?.length !== 1)
                return;
            const found = this.bindings.get(`scope:${pkgs[0].id}`)?.get(typeName)?.filter(s => types.has(s.kind));
            return found?.length === 1 ? found[0].id : undefined;
        };
        const exact = entry.exact.get(typeName);
        if (exact)
            return inPackage(exact);
        const matches = [...entry.wildcards].map(inPackage).filter((id) => !!id);
        return matches.length === 1 ? matches[0] : undefined;
    }
    finish(flows, diagnostics) {
        for (const work of this.deferred)
            work();
        const owners = new Map();
        const workflows = new Map();
        for (const symbol of this.symbols.values())
            if (symbol.bodyWorkflowId)
                owners.set(symbol.bodyWorkflowId, symbol);
        for (const flow of flows) {
            if (flow.kind !== "logic" || !flow.steps.length)
                continue;
            const entry = flow.steps[0];
            const language = flow.scope?.language;
            const structural = language && ["html", "css", "xml", "cmake", "dotnet"].includes(language);
            const id = !structural && this.bodies.get(siteKey(entry.source));
            let owner = owners.get(flow.id) ?? (id ? this.symbols.get(id) : undefined);
            if (!owner && this.files.has(entry.source.file)) {
                const { file } = entry.source;
                const fn = (language === "cmd" || language === "powershell") && entry.label !== file;
                const key = this.declare({ ...entry.source, name: entry.label, scopeId: this.root(file),
                    kind: fn ? "function" : "script", role: "definition", workflowId: flow.id, key: flow.id });
                owner = this.symbols.get(key);
            }
            if (owner) {
                owner.bodyWorkflowId = flow.id;
                flow.ownerSymbolId = owner.id;
                entry.symbolId ??= owner.id;
                owners.set(flow.id, owner);
            }
            workflows.set(flow.id, flow);
            for (const step of flow.steps)
                if (this.units.has(step.source.file))
                    step.span = this.span(step.source);
            flow.entryNodeId = entry.id;
            const outgoing = new Set(flow.edges.map(e => e.from));
            flow.exitNodeIds = flow.steps.filter(s => !outgoing.has(s.id)).map(s => s.id);
            for (const e of flow.edges)
                e.kind = !structural ? "control" : e.label === "contains" ? "contains" : "dependency";
            if (structural && owner)
                this.structure(flow, owner.id);
        }
        const classFlows = flows.filter(flow => flow.id.startsWith("class:"));
        for (const flow of classFlows) {
            const classes = new Set();
            for (const step of flow.steps.slice(0, flow.ownedCount)) {
                // A bodyless method opens nothing; its declaration has the same span.
                const id = step.opens ? owners.get(step.opens)?.id : this.bodies.get(siteKey(step.source));
                const owner = id && this.symbols.get(id);
                if (!owner)
                    continue;
                step.symbolId ??= owner.id;
                const parent = this.scopes.get(owner.scopeId)?.ownerSymbolId;
                if (parent && types.has(this.kind(parent)))
                    classes.add(parent);
            }
            if (classes.size === 1) {
                flow.ownerSymbolId = [...classes][0];
                owners.set(flow.id, this.symbols.get(flow.ownerSymbolId));
            }
        }
        this.linkOverrides();
        const units = new Map([...this.units.values()].map(unit => [unit.id, unit]));
        projectDeclaredTypes(flows, this.symbols, this.scopes, units);
        for (const flow of flows) {
            if (flow.kind === "logic")
                continue;
            for (const edge of flow.edges)
                edge.kind = edge.label === "calls" ? "call" : "dependency";
            for (const step of flow.steps) {
                const owner = step.opens && owners.get(step.opens);
                if (owner)
                    step.symbolId ??= owner.id;
            }
        }
        const sourceUnits = [...units.values()];
        projectClassMembers(flows.filter(flow => flow.id.startsWith("class:")), this.symbols, id => this.scopes.get(id)?.ownerSymbolId, new Map(sourceUnits.map(unit => [unit.id, unit.path])));
        const references = this.attach(workflows);
        for (const note of diagnostics) {
            const unit = this.units.get(note.split(":")[0]);
            if (unit && /syntax error|skipped|limit reached|parser failed/i.test(note))
                unit.coverage = "partial";
        }
        return { schemaVersion: semanticVersion, sourceUnits, modules: [...this.modules.values()],
            scopes: [...this.scopes.values()], symbols: [...this.symbols.values()], references };
    }
    structure(flow, owner) {
        const parents = new Map(flow.edges.filter(e => e.label === "contains").map(e => [e.to, e.from]));
        const scopes = new Map();
        for (const step of flow.steps) {
            const { language } = flow.scope;
            const element = (language === "html" || language === "xml") && step.label.startsWith("<");
            const selector = language === "css" && step.kind !== "entry";
            if ((!element && !selector) || !this.files.has(step.source.file))
                continue;
            const scopeId = scopes.get(parents.get(step.id) ?? "") ?? this.scope(owner);
            step.symbolId = this.declare({ ...step.source, scopeId, kind: element ? "element" : "selector", name: step.label });
            if (element)
                scopes.set(step.id, this.scope(step.symbolId));
        }
    }
    attach(workflows) {
        const references = [];
        const byFlow = new Map();
        for (const use of this.pending) {
            // Keep the exact span, but don't repeatedly copy entire call chains or
            // embedded argument literals into every intermediate member reference.
            const text = this.file(use.file);
            const raw = use.end - use.start <= 320 ? text.slice(use.start, use.end) : "";
            const name = raw && !/\/[/*]|[(`].*["'`]/s.test(raw) ? raw : "‹expression›";
            const symbolId = this.resolve(use);
            const ref = { name, mode: use.mode, ...(symbolId && { symbolId }), reference: this.span(use), scopeId: use.scopeId };
            if (use.call)
                ref.call = true;
            references.push(ref);
            let scope = this.scopes.get(use.scopeId);
            while (scope) {
                const owner = scope.ownerSymbolId ? this.symbols.get(scope.ownerSymbolId) : undefined;
                if (owner && (owner.bodyWorkflowId || callable.has(owner.kind))) {
                    const flow = owner.bodyWorkflowId && workflows.get(owner.bodyWorkflowId);
                    if (flow && flow.steps[0].source.file === use.file) {
                        ref.workflowId = flow.id;
                        if (!byFlow.has(flow))
                            byFlow.set(flow, []);
                        byFlow.get(flow).push(ref);
                    }
                    break;
                }
                scope = scope.parentScopeId ? this.scopes.get(scope.parentScopeId) : undefined;
            }
        }
        // Sweep ordered spans rather than comparing every reference to every step.
        for (const [flow, uses] of byFlow) {
            const steps = flow.steps.filter(s => s.kind !== "entry" && s.label !== "End")
                .sort((a, b) => a.source.start - b.source.start || b.source.end - a.source.end);
            const stack = [];
            let i = 0;
            for (const ref of uses.sort((a, b) => a.reference.start - b.reference.start)) {
                const { start, end } = ref.reference;
                while (i < steps.length && steps[i].source.start <= start)
                    stack.push(steps[i++]);
                while (stack.length && stack.at(-1).source.end <= start)
                    stack.pop();
                const step = stack.findLast(s => s.source.end >= end);
                if (!step)
                    continue;
                ref.stepId = step.id;
                if (ref.mode !== "write")
                    (step.reads ??= []).push(ref);
                if (ref.mode !== "read")
                    (step.writes ??= []).push(ref);
            }
        }
        return references;
    }
}
// Field initializers have no callable body. Attach these uses to selectable
// class rows only for navigation and Chat; do not invent exported workflows.
export function diagramUses(flows, references) {
    if (!references.some(r => !r.workflowId))
        return references;
    const rows = new Map();
    for (const flow of flows) {
        if (!flow.classDiagram)
            continue;
        for (const step of flow.steps.slice(0, flow.ownedCount)) {
            if (!step.span || step.opens)
                continue;
            const unit = step.span.sourceUnitId;
            if (!rows.has(unit))
                rows.set(unit, []);
            rows.get(unit).push({ span: step.span, workflowId: flow.id, stepId: step.id });
        }
    }
    if (!rows.size)
        return references;
    for (const list of rows.values())
        list.sort((a, b) => a.span.start - b.span.start);
    return references.map(ref => {
        if (ref.workflowId)
            return ref;
        const { sourceUnitId, start, end } = ref.reference;
        const row = rows.get(sourceUnitId)?.findLast(r => r.span.start <= start && r.span.end >= end);
        return row ? { ...ref, workflowId: row.workflowId, stepId: row.stepId } : ref;
    });
}
// Export only parser facts, never editable values, layouts, provider settings
// or temporary Chat diagrams. A focused view follows IDs, not matching names.
export function semanticDocument(snapshot, selected) {
    const index = snapshot.semantic;
    const flows = selected ? [selected] : snapshot.flows.filter(f => f.kind === "logic" && f.ownerSymbolId);
    const uses = selected ? index.references.filter(r => r.workflowId === selected.id) : index.references;
    const byStep = new Map();
    for (const ref of uses) {
        if (!ref.stepId)
            continue;
        if (!byStep.has(ref.stepId))
            byStep.set(ref.stepId, []);
        byStep.get(ref.stepId).push(ref);
    }
    const workflows = flows.map(flow => ({
        id: flow.id, name: flow.name, ownerSymbolId: flow.ownerSymbolId,
        entryNodeId: flow.entryNodeId, exitNodeIds: flow.exitNodeIds,
        nodes: flow.steps.map(({ id, kind, label, span, symbolId, opens }) => {
            const refs = byStep.get(id) ?? [];
            return { id, kind, label, symbolId, opens, source: span,
                reads: refs.filter(r => r.mode !== "write"), writes: refs.filter(r => r.mode !== "read") };
        }),
        edges: flow.edges.map(({ id, kind, from, to, label }) => ({ id, kind, from, to, label })),
    }));
    const project = { id: snapshot.projectId, name: snapshot.project, revision: snapshot.revision, section: snapshot.section ?? "" };
    // Uses without a step (e.g. initializers) are still part of the source model.
    const references = uses.filter(r => !r.stepId);
    if (!selected)
        return { ...index, project, references, workflows };
    const symbols = new Map(index.symbols.map(s => [s.id, s]));
    const scopes = new Map(index.scopes.map(s => [s.id, s]));
    const keep = new Set();
    function include(id) {
        if (id)
            keep.add(id);
    }
    include(selected.ownerSymbolId);
    for (const node of workflows[0].nodes) {
        include(node.symbolId);
        include(node.source?.sourceUnitId);
    }
    for (const use of uses) {
        include(use.symbolId);
        include(use.scopeId);
        include(use.reference.sourceUnitId);
    }
    // Include unused parameters and locals too. Do not expand siblings or callees.
    for (const scope of scopes.values())
        if (scope.ownerSymbolId === selected.ownerSymbolId)
            include(scope.id);
    for (const scope of scopes.values())
        if (scope.kind === "block" && scope.parentScopeId && keep.has(scope.parentScopeId))
            include(scope.id);
    for (const symbol of symbols.values())
        if (keep.has(symbol.scopeId))
            include(symbol.id);
    // Set iteration visits newly added IDs, stopping at the transitive closure.
    for (const id of keep) {
        const scope = scopes.get(id);
        include(scope?.ownerSymbolId);
        include(scope?.parentScopeId);
        const symbol = symbols.get(id);
        if (!symbol)
            continue;
        include(symbol.scopeId);
        for (const base of symbol.overrides ?? [])
            include(base);
        for (const o of symbol.occurrences)
            include(o.source.sourceUnitId);
        for (const p of symbol.signature?.parameters ?? [])
            include(p.symbolId);
    }
    const modules = subsetModules(index.modules, keep);
    return { schemaVersion: index.schemaVersion, project, workflows, references, modules,
        sourceUnits: index.sourceUnits.filter(s => keep.has(s.id)), scopes: index.scopes.filter(s => keep.has(s.id)),
        symbols: index.symbols.filter(s => keep.has(s.id)) };
}
// Sections and focused workflows can only expose references to local units.
export function subsetModules(modules, keep) {
    const subset = (ids) => ids.filter(id => keep.has(id));
    const result = modules.flatMap(m => {
        const sourceUnitIds = subset(m.sourceUnitIds);
        if (!sourceUnitIds.length)
            return [];
        const item = { ...m, sourceUnitIds };
        if (m.build?.origin === "declared" && m.build.symbolId && !keep.has(m.build.symbolId)) {
            item.build = { system: m.build.system, origin: "declared" };
        }
        if (m.build?.origin === "configured") {
            item.build = { ...m.build, generatedSourceUnitIds: subset(m.build.generatedSourceUnitIds),
                compileGroups: m.build.compileGroups.flatMap(group => {
                    const local = subset(group.sourceUnitIds);
                    return local.length ? [{ ...group, sourceUnitIds: local }] : [];
                }) };
        }
        return [item];
    });
    const ids = new Set(result.map(m => m.id));
    for (const item of result) {
        if (item.build?.origin === "configured")
            item.build.dependencyIds = item.build.dependencyIds.filter(id => ids.has(id));
    }
    return result;
}
