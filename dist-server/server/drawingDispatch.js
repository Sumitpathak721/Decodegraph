import { source } from "./extraLogic.js";
import { children, definitions, otherLanguage } from "./grammar.js";
// Keep offsets from the original tree. Only compare code in complete statements,
// never search comments, quoted examples, nested lambdas or catch blocks for calls.
function compact(node) {
    let text = node.text;
    for (const comment of node.descendantsOfType("comment").reverse()) {
        if (comment)
            text = text.slice(0, comment.startIndex - node.startIndex) + text.slice(comment.endIndex - node.startIndex);
    }
    return text.replace(/"(?:\\.|[^"\\])*"|\s+/g, part => part.startsWith('"') ? part : "");
}
function statement(file, node) {
    const result = { source: source(file, node), code: compact(node) };
    if (node.type === "if_statement") {
        const condition = node.childForFieldName("condition");
        const branch = node.childForFieldName("consequence");
        const yes = branch?.type === "compound_statement" ? children(branch) : [branch];
        if (condition)
            result.condition = compact(condition);
        if (yes.length === 1 && yes[0] && yes[0].type !== "if_statement")
            result.yes = statement(file, yes[0]);
    }
    return result;
}
function methods(files) {
    const found = new Map();
    const candidate = /\b(?:DrawingCmd\s*::\s*(?:onBegin(?:AcadCmd)?|execAcadCmdString)|AcCoreServer\s*::\s*(?:execAcadDrawingCmdString|completeAcadCommand|endAcadCmd)|doFD(?:Execute|Complete)Command)\s*\([^;{}]*\)\s*\{|\breturn\s+doFD(?:Execute|Complete)Command\s*\(/;
    for (const [file, text] of files) {
        if (otherLanguage(file) !== "cpp" || !candidate.test(text))
            continue;
        definitions(new Map([[file, text]]), [], fn => {
            const owner = fn.scope.containers.at(-1);
            const key = owner ? `${owner}::${fn.name}` : fn.name;
            if (!/^(?:DrawingCmd::(?:onBegin(?:AcadCmd)?|execAcadCmdString)|AcCoreServer::(?:execAcadDrawingCmdString|completeAcadCommand|endAcadCmd)|doFD(?:Execute|Complete)Command|\w+::(?:execute|complete)Command)$/.test(key))
                return;
            for (let p = fn.node.parent; p; p = p.parent)
                if (p.type.startsWith("preproc_"))
                    return;
            const parameters = fn.node.childForFieldName("declarator")?.childForFieldName("parameters");
            if (!parameters || fn.node.hasError)
                return;
            const params = children(parameters).map(p => p.childForFieldName("declarator")?.text.match(/\w+$/)?.[0] ?? "");
            const body = [];
            for (const n of children(fn.body)) {
                const block = n.type === "try_statement" && n.childForFieldName("body");
                for (const part of block ? children(block) : [n]) {
                    body.push(statement(file, part));
                    if (part.type === "return_statement" || part.type === "throw_statement")
                        break;
                }
                if (n.type === "return_statement" || n.type === "throw_statement")
                    break;
            }
            // Never choose between competing definitions by file order.
            found.set(key, found.has(key) ? undefined : { source: source(file, fn.node), params, body });
        }, true);
    }
    return found;
}
function contains(span, point) {
    return span.file === point.file && span.start <= point.start && point.end <= span.end;
}
// Reuse the generated call → contract → implementation edges. Several methods
// send the same message; only the sender inside this particular statement counts.
function route(files, ipc, call, methods, name) {
    for (const flow of ipc) {
        const sender = flow.steps.find(s => s.kind === "entry" && (s.members ?? [s.source]).some(site => contains(call.source, site)));
        if (!sender)
            continue;
        function next(step) {
            const target = flow.edges.find(e => e.from === step.id)?.to;
            return flow.steps.find(s => s.id === target);
        }
        const contract = next(sender);
        const receiver = contract && next(contract);
        if (!contract || !receiver || receiver.members || !/\.cs$/i.test(contract.source.file))
            continue;
        const { file, start, end } = contract.source;
        const contractText = files.get(file);
        if (!contractText || !/\bint\s+$/.test(contractText.slice(Math.max(0, start - 80), start)))
            continue;
        const signature = contractText.slice(start, end).replace(/\s+/g, "");
        if (name === "completeCommand" ? signature !== "completeCommand();"
            : !/^executeCommand\(string\[\]\w+,bool\w+,bool\w+\);$/.test(signature ?? ""))
            continue;
        for (const [key, method] of methods) {
            if (method && key.endsWith(`::${name}`) && contains(method.source, receiver.source))
                return { contract, method };
        }
    }
}
function startRequest(methods, add) {
    const begin = methods.get("DrawingCmd::onBegin")?.body.find(s => s.yes?.code === "onBeginAcadCmd();");
    if (begin?.condition !== "(!m_acadCmdName.empty()&&!isCmdStartedFromAcad())")
        return;
    add(begin, "Start only a named command that didn’t come from AutoCAD");
    const run = methods.get("DrawingCmd::onBeginAcadCmd")?.body.find(s => s.code === "execAcadCmdString(globalAcadCmdName(),acadCmdParam());");
    if (!run)
        return;
    add(run, "The default start uses the command name and options", { role: "default" });
    const build = methods.get("DrawingCmd::execAcadCmdString");
    if (!build)
        return;
    const [name, options, transparent] = build.params;
    const init = build.body.findIndex(s => /^(?:Ns::)?HString\w+=\w+;$/.test(s.code) && s.code.endsWith(`=${name};`));
    if (init < 0)
        return;
    const context = build.body[0].code.match(/^(?:Nu::)?CommandContext\*(\w+)=commandContext\(\);$/);
    const guard = build.body[init - 1];
    if (context && guard?.condition === `(!${context[1]})` && guard.yes?.code === "return;") {
        add(guard, "Stop if there’s no active command", { guard: ["Is the command still active", "Stop before sending input"] });
    }
    const text = build.body[init].code.match(/HString(\w+)=/)[1];
    const append = build.body[init + 1];
    if (![`(${options}!="")`, `(!${options}.empty())`].includes(append?.condition ?? "") ||
        append?.yes?.code !== `${text}+=" "+${options};`)
        return;
    add(append, "Add any options after the command name", { members: [build.body[init].source, append.source] });
    const send = build.body[init + 2];
    if (send?.code !== `AcCoreServer::get()->execAcadDrawingCmdString(${name},${text},commandContext()->asset(),${transparent});`)
        return;
    add(send, "Pass the text and current drawing to the server");
    return methods.get("AcCoreServer::execAcadDrawingCmdString");
}
function completeRequest(methods, add) {
    const request = methods.get("AcCoreServer::completeAcadCommand");
    const commit = request?.body[0];
    if (!commit || commit.code !== `endAcadCmd(true,${request?.params[0]});`)
        return;
    add(commit, "When asked to finish, choose completion over cancellation");
    return methods.get("AcCoreServer::endAcadCmd");
}
function serverCall(server, complete, add) {
    const { params, body } = server;
    const asset = params[complete ? 1 : 2];
    const lookup = body.findIndex(s => /^auto\w+=coreViewProxy\(/.test(s.code) && s.code.endsWith(`(${asset});`));
    if (lookup < 0)
        return;
    const proxy = body[lookup].code.match(/^auto(\w+)=/)[1];
    const guard = body[lookup + 1];
    if (guard?.condition !== `(!${proxy})` || guard.yes?.code !== (complete ? "return;" : "return1;"))
        return;
    add(guard, complete ? "Stop if the drawing isn’t connected" : "Return 1 if the drawing isn’t connected", {
        guard: ["Is the drawing connected", complete ? "Skip the finish request" : "Return 1 without starting the command"],
    });
    const rest = body.slice(lookup + 2);
    if (complete) {
        const call = rest.find(s => s.condition === `(${params[0]})`)?.yes;
        if (call?.code === `AsyncIpcCallHelper::get().callAsyncIPC_Int(&AcFD::FusionDocInteropProxy::completeCommand,${proxy});`)
            return call;
        return;
    }
    const index = rest.findIndex(s => /^\w+\.push_back\(/.test(s.code) && s.code.endsWith(`(${params[1]});`));
    if (index < 0)
        return;
    const list = rest[index].code.split(".")[0];
    add(rest[index], "Put the command text in the outgoing list");
    for (const s of rest.slice(index + 1)) {
        if (s.code === `AcCoreAcadCommandMgr::get()->addUncompletedAcadCommand(${asset},${params[0]});`) {
            add(s, "Mark the command as still in progress");
        }
        if (s.code.replace(/^\w+=/, "") === `SyncIpcCallHelper::call(&AcFD::FusionDocInteropProxy::executeCommand,${proxy},${list},${params[3]},${params[4]});`)
            return s;
    }
}
function backend(method, complete, add) {
    const { params, body } = method;
    const outcome = body.at(-2);
    if (!complete) {
        const [commands, transparent, ui] = params;
        let input;
        for (const s of body) {
            // A later use might clear, replace or pass the buffer by reference.
            if (input && s !== outcome && s.code.includes(input))
                return;
            if (s.condition === `(${commands}.size()<1)` && s.yes?.code === "return0;")
                add(s, "Return 0 for an empty command list", { guard: ["Is there a command to run", "Return 0 without sending input"] });
            if (s.condition === "(!AcApApp::theApp()->isGUIEnabled())" && s.yes?.code === "return0;")
                add(s, "Return 0 if the interface is disabled", { guard: ["Is the drawing interface enabled", "Return 0 while disabled"] });
            const prefix = /^if\(\w+\)(\w+)\+="'";else\1\+="\^C\^C";$/.exec(s.code);
            if (s.condition === `(${transparent})` && prefix) {
                add(s, "Choose whether to interrupt the current command");
            }
            const copy = /^for\([^{}]*\)\{AcString(\w+)\(ACJS_A2T\((\w+)\[\w+\]\.c_str\(\)\)\);(\w+)\+=\1;/.exec(s.code);
            if (copy && copy[2] === commands) {
                input = copy[3];
                const suffix = s.code.slice(copy[0].length);
                const append = `${input}+=L"\\n";}`;
                const missing = `${input}.right(1)!=L"\\n"`;
                if (suffix !== "}" && suffix !== `if(${missing})${append}` &&
                    suffix !== `if(${input}.compareNoCase(_T("\\3\\3"))!=0&&(${missing}))${append}`)
                    return;
                add(s, suffix === "}" ? "Copy the input into the command text" : "Copy the input and add Enter when needed");
            }
            if (/^auto\w+=\w+\.updateCurentAcadCmdMode\(/.test(s.code) && s.code.endsWith(`(${ui});`))
                add(s, "Set the command mode from the caller’s settings");
        }
        if (!input || outcome?.condition !== `(Acad::eOk==acedSendMenuStringToExecute(curDoc(),${input},true))`)
            return;
    }
    else if (outcome?.condition !== '(Acad::eOk==acDocManager->sendStringToExecute(curDoc(),_T("\\n"),false,false,AcFusionServiceHost::echoCommandLine()))')
        return;
    add(outcome, complete ? "Send Enter to the current drawing" : "Send the command text to the current drawing", { role: "send" });
    const fallback = body.at(-1);
    if (outcome.yes?.code === "return1;" && fallback?.code === "return0;") {
        add(outcome.yes, "Return 1 if AutoCAD accepted the request, otherwise 0", { kind: "result", role: "reply", members: [outcome.yes.source, fallback.source] });
    }
}
export function drawingDispatch(files, ipc) {
    const index = methods(files);
    function trace(complete) {
        const steps = [];
        const name = complete ? "completeCommand" : "executeCommand";
        const add = ({ source }, label, details) => {
            steps.push({ id: `drawing:${name}:${steps.length}`, kind: "action", label, source, fields: [], ...details });
        };
        const server = complete ? completeRequest(index, add) : startRequest(index, add);
        if (!server)
            return steps;
        const call = serverCall(server, complete, add);
        if (!call)
            return steps;
        add(call, complete ? "Send a separate request to finish" : "Send the list and settings and wait for a reply");
        const linked = route(files, ipc, call, index, name);
        if (linked) {
            const { contract, method } = linked;
            add(contract, complete ? "The receiver expects no extra input" : "The receiver expects command text and two settings");
            const target = complete ? "doFDCompleteCommand" : "doFDExecuteCommand";
            const forward = method.body[0];
            if (method.params.length === (complete ? 1 : 4) && forward?.code === `return${target}(${method.params.slice(1).join(",")});`) {
                add(forward, complete ? "Ask the drawing engine to finish" : "Pass the list and settings to the drawing engine");
                const handler = index.get(target);
                if (handler && handler.params.length === method.params.length - 1)
                    backend(handler, complete, add);
            }
        }
        // A literal server return is visible even if the generated route is missing.
        const last = server.body.at(-1);
        if (!complete && last?.code === "return0;")
            add(last, "The server returns 0 instead of forwarding the reply", { kind: "result" });
        return steps;
    }
    return { start: trace(false), complete: trace(true) };
}
