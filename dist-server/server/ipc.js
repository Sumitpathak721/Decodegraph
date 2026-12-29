import { posix } from "node:path";
import ts from "typescript";
import { cppFile, csharpFile, pythonFile, scriptLanguage } from "./extensions.js";
const maxSites = 8;
const perPage = 15;
const maxPages = 80;
// Preserve UTF-16 positions. Only simple channel literals survive; in particular
// quoted examples, comments, interpolations and escaped strings aren't code.
export function mask(file, text) {
    const python = /#.*|'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'?/g;
    const other = /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)|R"(\w{0,16})\([\s\S]*?\)\1"|"""[\s\S]*?(?:"""|$)|@"(?:""|[^"])*"|`(?:\\[\s\S]|[^`\\])*`?|"(?:\\[\s\S]|[^"\\\r\n])*"?|(?<!\d)'(?:\\[\s\S]|[^'\\\r\n])*'?/g;
    return text.replace(pythonFile.test(file) ? python : other, token => {
        if (/^(['"`])[\w.:/-]{1,100}\1$/.test(token))
            return token;
        return (token.startsWith("/") || token.startsWith("#") ? " " : "~").repeat(token.length);
    });
}
function site(file, start, label, length) {
    return { file, start, end: start + length, label };
}
function route(routes, key) {
    let value = routes.get(key);
    if (!value)
        routes.set(key, value = { send: [], receive: [] });
    return value;
}
const transport = /\b(?:ipc(?:renderer|main|client|server|bridge)?|rpc(?:client|server)?|webcontents|messagebus|eventbus|channel|bus)\b|(?:ipc|rpc)(?:handler|method|listener)\b/i;
const calls = /\b(ipc(?:renderer|main|client|server|bridge)?|rpc(?:client|server)?|webcontents|messagebus|eventbus|channel|bus)\s*(?:\.|->|::)\s*(\w+)\s*\(\s*(["'`])([\w.:/-]{1,100})\3(?=\s*[,)])/gi;
const handlers = /(?:@|\[)((?:ipc|rpc)(?:handler|method|listener))\s*\(\s*(["'])([\w.:/-]{1,100})\2(?=\s*[,)])/gi;
function literalChannels(file, code, channels, text) {
    // A registration can contain a complete callback. Its enclosing function may
    // register many unrelated channels, so use the call's own source span.
    const ends = new Map();
    if (scriptLanguage(file) && code.match(calls)) {
        const unit = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
        function visit(node) {
            if (ts.isCallExpression(node))
                ends.set(node.getStart(unit), node.end);
            ts.forEachChild(node, visit);
        }
        visit(unit);
    }
    function record(key, send, m, label, channel) {
        const list = route(channels, `${key}:${channel}`)[send ? "send" : "receive"];
        if (list.length >= maxSites)
            return;
        const display = /password|secret|token|api[_-]?key|credential|[A-Za-z0-9_-]{32,}/i.test(channel) ? "(hidden channel)" : channel;
        const end = ends.get(m.index) ?? m.index + m[0].length;
        list.push(site(file, m.index, `${label} · ${display}`, end - m.index));
    }
    for (const m of code.matchAll(calls)) {
        const [, api, method, , channel] = m;
        const op = method.toLowerCase().replaceAll("_", "");
        const send = /^(?:send|sendsync|invoke|call|request|publish|emit|postmessage|notify)(?:async)?$/.test(op);
        if (!send && !/^(?:on|once|handle|handleonce|register|registerhandler|subscribe|listen|receive|addlistener|bind|onmessage)$/.test(op))
            continue;
        // Electron has separate request, event and reverse event paths. Generic
        // IPC listeners can receive a renderer event, but ipcMain.handle cannot.
        const receiver = api.toLowerCase();
        if (receiver === "ipcrenderer" && send && !["send", "sendsync", "invoke", "postmessage"].includes(op))
            continue;
        if (receiver === "ipcmain" && send)
            continue;
        if (receiver === "webcontents" && !["send", "postmessage"].includes(op))
            continue;
        const key = receiver === "webcontents" || (receiver === "ipcrenderer" && !send) ? "reverse"
            : (receiver === "ipcrenderer" && op !== "invoke") || (receiver === "ipcmain" && !op.startsWith("handle")) ? "event"
                : receiver.startsWith("ipc") ? "ipc" : receiver.startsWith("rpc") ? "rpc" : receiver;
        record(key, send, m, `${api}.${method}`, channel);
        if (!send && key === "ipc" && receiver !== "ipcmain")
            record("event", false, m, `${api}.${method}`, channel);
    }
    for (const m of code.matchAll(handlers)) {
        const key = m[1].slice(0, 3).toLowerCase();
        record(key, false, m, m[1], m[3]);
        if (key === "ipc")
            record("event", false, m, m[1], m[3]);
    }
}
// acad_json_rpc maps a C# source to a generated C++ namespace. An isolated
// source snapshot can omit CMake; in that case require the JsonRpcGen import.
function generators(files, names) {
    const bindings = new Map();
    for (const file of names) {
        if (!/(?:^|\/)CMakeLists\.txt$/i.test(file))
            continue;
        const text = files.get(file).replace(/#\[(=*)\[[\s\S]*?\]\1\]|#.*/g, "");
        for (const match of text.matchAll(/\bacad_json_rpc\s*\(([^)]*)\)/gi)) {
            const namespace = /\bCPP_NAMESPACE\s+["']?(\w+)/.exec(match[1]);
            const source = /\bSOURCE\s+["']?(?:\$\{CMAKE_CURRENT_SOURCE_DIR\}\/)?([\w./-]+\.cs)\b/.exec(match[1]);
            if (source && namespace)
                bindings.set(posix.join(posix.dirname(file), source[1]), namespace[1]);
        }
    }
    return bindings;
}
function declarations(file, code, namespace, contracts) {
    if (!namespace && !/\busing\s+Autodesk\.JsonRpcGen\s*;/.test(code))
        return;
    const interfaces = /\binterface\s+(\w+)\s*\{/g;
    for (const declaration of code.matchAll(interfaces)) {
        const name = declaration[1];
        const start = declaration.index + declaration[0].length;
        let depth = 1, end = start;
        for (; end < code.length && depth; end++) {
            if (code[end] === "{")
                depth++;
            if (code[end] === "}")
                depth--;
        }
        if (depth)
            break;
        const members = new Map();
        const ambiguous = new Set();
        // Attribute calls such as [Flags((int)Mode.Document)] must not consume
        // the actual method through its semicolon. Keep array parameters (T[]).
        const body = code.slice(start, end - 1).replace(/\[\s*[a-zA-Z_][^[\];{}]*\]/g, attribute => " ".repeat(attribute.length));
        const signatures = /\b(\w+)\s*(?:\([^;{}]*\)\s*;|\{((?:\s*(?:get|set)\s*;)+)\s*\})/g;
        for (const m of body.matchAll(signatures)) {
            const methods = m[2] ? [...m[2].matchAll(/get|set/g)].map(part => `${part[0]}_${m[1]}`) : [m[1]];
            for (const method of methods) {
                if (members.has(method))
                    ambiguous.add(method);
                members.set(method, site(file, start + m.index, `${name}.${method}`, m[0].length));
            }
        }
        for (const method of ambiguous)
            members.delete(method);
        const entries = contracts.get(name) ?? [];
        entries.push({ namespace, members });
        contracts.set(name, entries);
    }
}
// Scan masked source once, in match order. Only a file-level using directive
// can qualify a bare out-of-line definition outside its declaring namespace.
function cppScope(code) {
    const tokens = code.matchAll(/\busing\s+namespace\s+([\w:]+)\s*;|\bnamespace\s*([\w:]*)\s*\{|[{}]/g);
    const stack = [];
    const imports = new Set();
    let next = tokens.next();
    return (offset) => {
        while (!next.done && next.value.index < offset) {
            const [token, imported, namespace] = next.value;
            if (imported) {
                if (!stack.length)
                    imports.add(imported);
            }
            else if (token === "}")
                stack.pop();
            else
                stack.push(namespace === "" ? "(anonymous)" : namespace ?? "");
            next = tokens.next();
        }
        return { namespace: stack.filter(Boolean).join("::"), imports };
    };
}
function implementations(code, contracts, classes) {
    const scope = cppScope(code);
    const derived = /\b(?:class|struct)\s+(?:\w+\s+)?(\w+)\s*(?:final\s*)?:([^;{}]{1,500})\{/g;
    for (const declaration of code.matchAll(derived)) {
        for (const base of declaration[2].matchAll(/\bpublic\s+(\w+)::(\w+)\b/g)) {
            const [, namespace, name] = base;
            const options = contracts.get(name)?.filter(c => !c.namespace || c.namespace === namespace);
            if (options?.length !== 1)
                continue;
            const key = declaration[1];
            const owner = scope(declaration.index).namespace;
            if (owner.includes("(anonymous)"))
                continue;
            const binding = { qualified: `${namespace}::${name}`, members: options[0].members, owner };
            classes.set(key, classes.has(key) ? null : binding);
        }
    }
}
function generatedCalls(file, code, classes, routes) {
    // A helper taking a member pointer is a call; a bare &Proxy::method
    // assignment is not. Reject definitions of generated proxy functions.
    const proxies = /\b(?:(?:SyncIpcCallHelper::call|callAsyncIPC\w*)\s*\(\s*&\s*)?(\w+::\w+)Proxy::(\w+)\s*([,(])/g;
    for (const m of code.matchAll(proxies)) {
        const methods = routes.get(m[1]);
        if (!methods?.has(m[2]) || m[0].includes("&") !== (m[3] === ","))
            continue;
        const after = m.index + m[0].length;
        if (m[3] === "(" && /^[^;{}()]*\)\s*\{/.test(code.slice(after, after + 4096)))
            continue;
        const list = methods.get(m[2]).send;
        // The drawing adapter needs the actual sending statement, not just
        // the first few examples of a widely shared generated method.
        const limit = m[1] === "AcFD::FusionDocInterop" && /^(execute|complete)Command$/.test(m[2]) ? 256 : maxSites;
        if (list.length < limit)
            list.push(site(file, m.index, `${m[1]}Proxy::${m[2]}`, m[0].length));
    }
    const scope = cppScope(code);
    const definitions = /\b((?:\w+\s*::\s*)*)(\w+)::(\w+)\s*\(/g;
    for (const m of code.matchAll(definitions)) {
        const [, prefix, name, method] = m;
        const binding = classes.get(name);
        if (!binding?.members.has(method))
            continue;
        const after = m.index + m[0].length;
        if (!/^[^;{}()]*\)\s*(?:const\s*)?\{/.test(code.slice(after, after + 4096)))
            continue;
        const { namespace, imports } = scope(m.index);
        const owner = [namespace, prefix.replace(/\s/g, "").slice(0, -2)].filter(Boolean).join("::");
        if (owner !== binding.owner && (owner || !imports.has(binding.owner)))
            continue;
        const target = routes.get(binding.qualified).get(method);
        const label = [binding.owner, name, method].filter(Boolean).join("::");
        if (target.receive.some(s => s.label === label))
            target.ambiguous = true;
        else if (target.receive.length < maxSites)
            target.receive.push(site(file, m.index, label, m[0].length));
    }
}
function navigation(files, logic) {
    const owners = new Map();
    for (const flow of logic) {
        if (flow.kind !== "logic" || !flow.steps.length)
            continue;
        const file = flow.steps[0].source.file;
        const local = owners.get(file) ?? [];
        local.push(flow);
        owners.set(file, local);
    }
    const lines = new Map();
    function source({ file, start, end }) {
        let offsets = lines.get(file);
        if (!offsets) {
            offsets = [0];
            const text = files.get(file);
            for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
                offsets.push(i + 1);
            lines.set(file, offsets);
        }
        let lo = 0, hi = offsets.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (offsets[mid] <= start)
                lo = mid + 1;
            else
                hi = mid;
        }
        return { file, start, end, line: lo };
    }
    return (sites) => {
        const first = source(sites[0]);
        let owner;
        for (const flow of owners.get(first.file) ?? []) {
            const span = flow.steps[0].source;
            if (span.start <= first.start && first.end <= span.end && (!owner || span.start >= owner.steps[0].source.start))
                owner = flow;
        }
        return { source: first, ...(sites.length > 1 && { members: sites.map(source) }), ...(owner && { opens: owner.id }) };
    };
}
export function ipcFlows(files, diagnostics, logic) {
    const names = [...files.keys()].sort();
    const namespaces = generators(files, names);
    const contracts = new Map();
    const channels = new Map();
    const native = [];
    for (const file of names) {
        const text = files.get(file);
        if (cppFile.test(file))
            native.push(file);
        else if (!csharpFile.test(file) && !/\.java$/i.test(file) && !pythonFile.test(file) && !scriptLanguage(file))
            continue;
        const cs = /\.cs$/i.test(file) && text.includes("interface");
        const literal = transport.test(text);
        if (!cs && !literal)
            continue;
        const code = mask(file, text);
        if (cs)
            declarations(file, code, namespaces.get(file), contracts);
        if (literal)
            literalChannels(file, code, channels, text);
    }
    const groups = new Map();
    if (contracts.size) {
        const classes = new Map();
        for (const file of native) {
            const text = files.get(file);
            if (/\bpublic\s+\w+::/.test(text))
                implementations(mask(file, text), contracts, classes);
        }
        for (const binding of classes.values()) {
            if (!binding || groups.has(binding.qualified))
                continue;
            const methods = new Map();
            for (const [name, contract] of binding.members)
                route(methods, name).contract = contract;
            groups.set(binding.qualified, methods);
        }
        if (groups.size) {
            // Prefer production endpoints over test doubles for the primary link.
            const test = /(?:^|\/)\w*tests?(?:\/|\.)/i;
            native.sort((a, b) => Number(test.test(a)) - Number(test.test(b)));
            for (const file of native) {
                const text = files.get(file);
                if (!text.includes("::"))
                    continue;
                for (const owner of text.matchAll(/\b(\w+)::/g)) {
                    if (!owner[1].endsWith("Proxy") && !classes.has(owner[1]))
                        continue;
                    generatedCalls(file, mask(file, text), classes, groups);
                    break;
                }
            }
        }
    }
    groups.set("channels", channels);
    const locate = navigation(files, logic);
    const flows = [];
    for (const [name, routes] of groups) {
        const matched = [...routes.values()].filter(r => !r.ambiguous && r.send.length && r.receive.length);
        for (let i = 0; i < matched.length; i += perPage) {
            if (flows.length >= maxPages) {
                diagnostics.push(`IPC: showing the first ${maxPages} diagrams.`);
                return flows;
            }
            const page = 1 + i / perPage;
            const id = `ipc:${name}:${page}`;
            const suffix = matched.length > perPage ? ` · ${page}/${Math.ceil(matched.length / perPage)}` : "";
            const flow = { id, kind: "journey", name: `IPC · ${name}${suffix}`, steps: [], edges: [] };
            function step(sites, kind, title) {
                const key = `${id}:s${flow.steps.length}`;
                flow.steps.push({ id: key, kind, label: `${title} · ${sites[0].label}`, ...locate(sites), fields: [] });
                return key;
            }
            function link(from, to, label) {
                flow.edges.push({ id: `${id}:e${flow.edges.length}`, from, to, label });
            }
            for (const { send, contract, receive } of matched.slice(i, i + perPage)) {
                const caller = step(send, "entry", "Call site");
                const via = contract ? step([contract], "action", "C# contract") : caller;
                if (contract)
                    link(caller, via, "Inferred proxy mapping");
                const handler = step(receive, "result", contract ? "Implementation site" : "Listener site");
                link(via, handler, contract ? "Inferred RPC dispatch" : "Inferred channel dispatch");
            }
            flows.push(flow);
        }
    }
    return flows;
}
