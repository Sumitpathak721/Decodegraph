import { drawingDispatch } from "./drawingDispatch.js";
import { actionMenus } from "./actionMenus.js";
import { answered } from "./experienceChecks.js";
import { definitions } from "./grammar.js";
import { mask } from "./ipc.js";
import { commandSource, nativeCommands } from "./nativeCommands.js";
import { plainText } from "./plainText.js";
const placementHandler = /^DrawingView(?:Base|Section|Detail|Auxiliary)Cmd$/;
// Never resolve an overloaded method or multiply registered name by file order.
function unique(map, key, value) {
    map.set(key, map.has(key) ? null : value);
}
function evidence(files, commands) {
    const parents = new Map();
    const macros = new Map();
    const registrations = [];
    const registered = new Map();
    const methods = new Map();
    const handlers = new Set(commands.flatMap(c => [c.handler, c.definition]));
    const hasViews = commands.some(c => placementHandler.test(c.handler));
    if (hasViews)
        handlers.add("DrawingViewCmd");
    const candidates = new Set(commands.flatMap(c => [c.factory.file, c.source.file]));
    const source = (file, start, length) => ({
        file, start, end: start + length, line: files.get(file).slice(0, start).split("\n").length,
    });
    for (const [file, text] of files) {
        if (!commandSource(file))
            continue;
        if (hasViews && /\bDrawingView(?:Base|Section|Detail|Auxiliary)?Cmd::(?:addViewAppearance|onSubCommandInputEventSink|onSubCreateCommandInputs|onGroupViewAppearance|onBegin|onResume)\s*\(/.test(text))
            candidates.add(file);
        if (/\b(?:acquirePlacement|doInsert|onBeginAcadCmd|viewBaseCmdEntry|appendPositionToCommandParameter|onSubEnd)\s*\(/.test(text)
            && !/\.h\w*$/i.test(file))
            candidates.add(file);
        if (!/ARX_COMMAND_ENTRY|setCommandRegistration|#\s*define\s+(?:G_CMD_|FD\w*CMD)|:\s*public\s+\w*Cmd\b/.test(text))
            continue;
        const code = mask(file, text);
        for (const m of code.matchAll(/\bclass\s+(?:\w+\s+)?(\w+)\s*(?:final\s*)?:\s*public\s+(\w+)\s*\{/g)) {
            unique(parents, m[1], m[2]);
        }
        for (const m of code.matchAll(/^[ \t]*#\s*define\s+(\w+)\s+(?:_T\(\s*)?L?"(\w+)"[ \t]*\)?[ \t]*\r?$/gm)) {
            unique(macros, m[1], m[2]);
        }
        for (const m of code.matchAll(/\b(?:ARX_COMMAND_ENTRY|setCommandRegistration)\s*\([^,;{}]{1,100},\s*(?:AcString\(\s*)?(\w+)\s*\)?\s*,[^,;{}]{1,100},[^,;{}]{1,200},\s*&?(\w+::\w+)\s*[,)]/g)) {
            registrations.push({ symbol: m[1], source: source(file, m.index, m[0].length), callback: m[2] });
            candidates.add(file);
        }
    }
    for (const item of registrations) {
        const name = macros.get(item.symbol);
        if (name)
            unique(registered, name, item);
    }
    const callbacks = new Set(registrations.map(r => r.callback));
    // Release each syntax tree before scanning the next source file.
    for (const file of candidates) {
        const text = files.get(file);
        definitions(new Map([[file, text]]), [], fn => {
            const owner = fn.scope.containers.at(-1);
            const key = owner ? `${owner}::${fn.name}` : fn.name;
            if (fn.body.hasError || !(callbacks.has(key) || handlers.has(owner ?? "") ||
                /^(?:onBeginAcadCmd|onSubEnd|onBegin|onEnd|viewBaseCmdEntry|executeCore|acquirePlacement|doInsert|executeCommand|createTable|createRectangle|createCircle|acadCommandName|execute)$/.test(fn.name)))
                return;
            unique(methods, key, { file, start: fn.body.startIndex, code: mask(file, fn.body.text) });
        }, true);
    }
    function site(method, pattern) {
        const body = methods.get(method);
        if (!body)
            return;
        const match = pattern.exec(body.code);
        if (match)
            return source(body.file, body.start + match.index, match[0].length);
    }
    function inherited(handler, name) {
        const seen = new Set();
        let owner = handler;
        while (owner && !seen.has(owner)) {
            seen.add(owner);
            const key = `${owner}::${name}`;
            if (methods.has(key))
                return methods.get(key) ? key : undefined;
            owner = parents.get(owner);
        }
    }
    return { registered, site, inherited };
}
// Both views share decisions. Transport details only appear in the trace.
function journey(command, index) {
    const id = `command:${command.id}`;
    const title = plainText(command.title.replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Za-z])(\d)/g, "$1 $2").replace(/(\d)([A-Za-z])/g, "$1 $2"));
    if (!title)
        return;
    const trace = { id, name: title, kind: "journey", steps: [], edges: [] };
    const steps = [];
    const paths = [];
    const action = `You choose “${title}”.`;
    let previous;
    let edge;
    function add(kind, label, source, link = edge, members) {
        const key = `${id}:s${trace.steps.length}`;
        trace.steps.push({ id: key, kind, label, source, members, fields: [] });
        if (previous)
            trace.edges.push({ id: `${id}:e${trace.edges.length}`, from: previous, to: key, label: link });
        previous = key;
        edge = undefined;
        return key;
    }
    function operation(text, source, link) {
        steps.push({ kind: "operation", text });
        add("action", text, source, link);
    }
    function check(test, source, stop, stopSite = source) {
        const key = add("decision", test.question.replace(/\?$/, ""), source);
        paths.push({ steps: [...steps, answered(test, false)], status: "stopped", result: stop });
        add("result", stop, stopSite, "No");
        previous = key;
        edge = "Yes";
        steps.push(answered(test, true));
    }
    function finish(result, source, status = "neutral", repeat = false) {
        paths.push({ steps, result, status, ...(repeat && { next: [id] }) });
        add(status === "unknown" ? "unknown" : "result", result, source);
        // Dialog events are alternatives, not operations on every placement path.
        viewOptions(command.handler, index, (path, site, parent) => {
            const existing = trace.steps.find(s => s.source.file === site.file && s.source.start === site.start);
            previous = parent ?? factory;
            const step = existing?.id ?? add("action", path.join(" · "), site, "Optional");
            (trace.options ??= []).push({ path, step });
            return step;
        });
        return { id, title: trace.name, action, paths, trace, partial: true };
    }
    function chain(items, custom = false) {
        let sent;
        for (const s of items) {
            if (custom && s.role === "default")
                continue;
            if (s.guard) {
                const [question, stop] = s.guard;
                const key = add("decision", question, s.source);
                add("result", stop, s.source, "No");
                previous = key;
                edge = "Yes";
            }
            else {
                const key = add(s.kind, s.label, s.source, s.role === "reply" ? "Reply" : undefined, s.members);
                if (s.role === "send")
                    sent = { key, source: s.source };
            }
        }
        // The caller's status code is not input to the registered command. The
        // engine may dispatch it independently once the request has been accepted.
        if (sent) {
            previous = sent.key;
            edge = "Drawing input";
        }
        return sent?.source;
    }
    add("entry", action, command.source);
    if (command.registration)
        add("action", `Registered tool · ${command.definition}`, command.registration, "UI binding");
    const factory = add("action", `Create ${command.handler}`, command.factory, "Tool selected");
    function placement() {
        if (!/\bplace(?:ment)?\b/i.test(trace.name))
            trace.name += " placement";
    }
    return { add, operation, check, finish, chain, placement };
}
function viewOptions(handler, { site }, option) {
    if (!placementHandler.test(handler))
        return;
    const inputs = `${handler}::onSubCreateCommandInputs`;
    const events = `${handler}::onSubCommandInputEventSink`;
    const appearance = "DrawingViewCmd::addViewAppearance";
    const shared = "DrawingViewCmd::onSubCommandInputEventSink";
    const hasAppearance = site(inputs, /\baddViewAppearance\(pInputSet\)/);
    if (handler === "DrawingViewBaseCmd") {
        // The displayed configuration is read-only. The chooser runs before placement.
        const chooser = site(`${handler}::onBegin`, /executeCommand\(\s*SwitchConfigurationCmdDef::info\(\)->key\(\),\s*ctx\)/);
        const choice = site(`${handler}::onResume`, /if\s*\(!selectedRowId\.empty\(\)\)/);
        if (chooser && choice)
            option(["Change configuration"], choice);
        const orientation = site(events, /\bhandleOrientationInputValueChanged\(\)/);
        if (orientation && hasAppearance && site(appearance, /\bonGroupViewAppearance\(/)
            && site(`${handler}::onGroupViewAppearance`, /\bcreateInputOrientation\(/))
            option(["Orientation"], orientation);
        const reference = site(events, /\bhandleReferenceInputValueChanged\(\)/);
        if (reference && site(inputs, /\baddReferenceInput\(/))
            option(["Reference"], reference);
        const representation = site(events, /\bhandleRepresentationInputValueChanged\(\)/);
        if (representation && site(inputs, /\baddRepresentationInput\(/))
            option(["Representation"], representation);
    }
    if (!hasAppearance || !site(events, /\bDrawingViewCmd::onSubCommandInputEventSink\(inputEventArgs\)/))
        return;
    const scale = site(shared, /\bpInput\s*==\s*m_inputScale\b/);
    if (scale && site(appearance, /\bm_inputScale\s*=\s*createInputScale\(/)) {
        const parent = option(["Scale"], scale);
        const preset = site(shared, /\bscale\s*=\s*m_scaleValues\[value\]/);
        const custom = site(shared, /\bparseScale\(value\.c_str\(\),\s*asset\(\),\s*scale\)/);
        if (preset)
            option(["Scale", "Choose a preset"], preset, parent);
        if (custom)
            option(["Scale", "Enter a custom scale"], custom, parent);
    }
    const style = site(shared, /\bpInput\s*==\s*m_inputViewStyle\b/);
    if (style && site(appearance, /\bm_inputViewStyle\s*=\s*createInputViewStyle\(/)) {
        const parent = option(["View style"], style);
        const quality = site(shared, /\bpInput\s*==\s*m_improveViewQuality\b/);
        if (quality && site(appearance, /\bcreateInputImproveViewQuality\(/) && site(shared, /\bm_improveViewQuality->show\(\)/))
            option(["View style", "Improve shaded view quality"], quality, parent);
    }
}
// Require the interactive callback, not a similarly named automation API.
function viewPlacement(flow, entry, { site }) {
    const callback = site(entry.callback, /\bviewBaseCmdEntry\s*\(\s*\)/);
    const execute = site("viewBaseCmdEntry", /\bAcSyViewBaseCmd\s+(\w+)\s*;\s*\1\.execute\(\)/);
    const source = site("AcSyViewBaseCmd::execute", /selectSourceModelData\s*\(\s*sourceModelData\s*\)/);
    const core = site("AcSyViewBaseCmd::execute", /return\s+executeCore\(sourceModelData\)/);
    const run = "AcSyViewBaseCmd::executeCore";
    const placement = site(run, /placement\s*=\s*acquirePlacement\(pViewRepInfo\)/);
    const drag = site("AcSyViewBaseCmd::acquirePlacement", /mpJig->doView\(\)/);
    const apply = site(run, /if\s*\(placement\s*==\s*PlacementResult::kProceed\)\s*\{\s*applyPlacement\(pViewRepInfo\)/);
    const cancel = site(run, /onPlacementCancelled\(\)/);
    const commit = site(run, /if\s*\(processRequests\(\)\)\s*\{\s*transaction\.commit\(\)/);
    const notify = site(run, /notifyObjectCreated\(pViewRepInfo->viewRepId\(\)\)/);
    if (!callback || !execute || !source || !core || !placement || !drag || !apply || !cancel || !commit || !notify)
        return;
    flow.placement();
    flow.add("action", "Run the interactive base view tool", execute, "Entry point", [callback, execute]);
    flow.check({ question: "Is the source model ready?", yes: "The model can be used for the view.",
        no: "Model selection didn’t finish normally." }, source, "The drawing stops before placement.");
    flow.add("action", "Pass the selected model into view creation", core, "Yes · model data");
    const scale = site(run, /autoScaleToLayout\(\)/);
    if (scale)
        flow.operation("Fit the view to the sheet.", scale);
    flow.operation("Choose where to place the view on the sheet.", drag);
    flow.add("action", "Return the placement choice", placement, "Drag result");
    const unresolved = site(run, /HasError\(AcSy::eErrorViewSourceUnresolved\)/);
    if (unresolved)
        flow.check({ question: "Can the drawing still find the model?", yes: "The link is available.",
            no: "The drawing lost its link to the model." }, unresolved, "The drawing reports a problem with the source model.");
    flow.check({ question: "Did you finish placing the view?", yes: "You chose a position.",
        no: "Placement was cancelled or interrupted." }, apply, "The drawing cleans up the unfinished placement.", cancel);
    flow.operation("Apply the chosen position to the view.", apply);
    flow.check({ question: "Could the drawing create the view?", yes: "The drawing accepted the changes.",
        no: "Creation didn’t finish." }, commit, "The view wasn’t confirmed.");
    flow.add("action", "Commit the view and report its identifier", notify, "Yes · view ID");
    return flow.finish("The base view is added to the drawing.", notify, "success");
}
function tablePlacement(flow, entry, { site }) {
    const owner = entry.callback.split("::")[0];
    const callback = site(entry.callback, /\b(\w+)\s+(\w+)\s*;\s*\2\.executeCommand\(\)/);
    const insertion = site(`${owner}::executeCommand`, /\bes\s*=\s*doInsert\(\)/);
    const run = `${owner}::doInsert`;
    const database = site(run, /if\s*\(pDb\s*==\s*nullptr\)\s*\{\s*return\s+Acad::eNoDatabase/);
    const load = site(run, /!\w+::loadAcTableCRX\(\)/);
    const build = site(run, /es\s*=\s*\w+::createTable\(pTable,\s*pDb,\s*prompt\)/);
    const ready = site(run, /if\s*\(!eOkVerify\(es\)\)\s*return es/);
    const preview = site(run, /status\s*=\s*pfnAcTableJig\(pDb,\s*pTable,\s*prompt,/);
    const accepted = site(run, /if\s*\(status\s*!=\s*AcEdJig::DragStatus::kCancel\)/);
    const save = site(run, /es\s*=\s*postToDb\(pTable\)/);
    if (!callback || !insertion || !build || !ready || !preview || !accepted || !save)
        return;
    flow.placement();
    flow.add("action", "Start table insertion", callback, "Registered handler");
    if (database)
        flow.check({ question: "Is a drawing available?", yes: "A drawing is open.", no: "There’s no active drawing." }, database, "There is no drawing to place the table in.");
    if (load)
        flow.check({ question: "Can the table tool load?", yes: "The tool is available.", no: "The required tool is missing." }, load, "Table placement can’t start.");
    flow.operation("Prepare a table and placement instructions.", build);
    flow.check({ question: "Is the table ready to place?", yes: "There’s a table to position.", no: "The table couldn’t be prepared." }, ready, "The table preview can’t open.");
    flow.operation("Choose a position on the sheet.", preview, "Yes · table + prompt");
    flow.check({ question: "Did you continue without cancelling?", yes: "Placement wasn’t cancelled.", no: "You cancelled." }, accepted, "The preview closes without inserting a table.");
    flow.operation("Try to add the table to the drawing.", save, "Yes · placement");
    const selection = site(run, /pickfirstSelectTableCell\(pTable->objectId\(\),\s*0,\s*0\)/);
    if (selection)
        flow.operation("If there’s a title row, request selection of its first cell.", selection, "Table ID");
    flow.add("action", "Return insertion status to the command", insertion, "Status");
    return flow.finish("The tool requests insertion. A successful save isn’t confirmed here.", insertion);
}
function sketchInputs(flow, command, { site }) {
    // The companion API documents the input format for the same native tool.
    // It isn't called by the UI. Never transfer its validation or return value.
    if (command.param)
        return;
    const name = command.command?.name;
    if (name === "RECTANG" && site("RectangleUtils::acadCommandName", /return\s+"RECTANG"/)) {
        const first = site("RectangleUtils::createRectangle", /DrawingPoint2D\{corner\.first,\s*corner\.second\}/);
        const next = site("RectangleUtils::createRectangle", /DrawingPoint2D\{diagonal\.first,\s*diagonal\.second\}/);
        if (first && next && first.start < next.start) {
            flow.operation("Pick the first corner on the canvas.", first, "Input example");
            flow.operation("Pick the opposite corner to set the size.", next, "Second point");
        }
    }
    if (name === "CIRCLE" && site("CircleUtils::acadCommandName", /return\s+"CIRCLE"/)) {
        const center = site("CircleUtils::createCircle", /DrawingPoint2D\{center\.first,\s*center\.second\}/);
        const radius = site("CircleUtils::createCircle", /appendStringToCommandParameter\([^;]{1,150}%\s*radius\)/);
        if (center && radius && center.start < radius.start) {
            flow.operation("Pick the center of the circle.", center, "Input example");
            flow.operation("Set the radius of the circle.", radius, "Size");
        }
    }
}
function describe(command, index, dispatch) {
    const flow = journey(command, index);
    if (!flow)
        return;
    const { site, inherited, registered } = index;
    const { handler, factory } = command;
    const name = command.command?.name;
    const inputs = inherited(handler, "onSubCreateCommandInputs");
    const begin = inherited(handler, "onBeginAcadCmd");
    const setup = site(`${handler}::setupViewBaseCmd`, /execAcadCmdString\(globalAcadCmdName\(\),\s*commandString\)/);
    const custom = begin && site(begin, /setupViewBaseCmd\(\)/) && setup;
    if (!name || !command.command || !(custom || (begin && site(begin, /execAcadCmdString\(globalAcadCmdName\(\)/)))) {
        flow.operation("Prepare the selected tool.", factory);
        const input = inputs && site(inputs, /\b\w+CommandInput::make\s*\(/);
        if (input)
            flow.operation("Prepare the controls for your choices.", input);
        return flow.finish("The next interaction couldn’t be traced from this tool.", input || factory, "unknown");
    }
    const { source, declaration } = command.command;
    flow.add("action", `Drawing command · ${name}`, source, "Command name", declaration && [source, declaration]);
    if (custom) {
        const config = site(`${handler}::onResume`, /if\s*\(!selectedRowId\.empty\(\)\)/);
        const cancel = site(`${handler}::onResume`, /cancelAndEndCommand\(\)/);
        if (config && cancel)
            flow.check({ question: "If asked, did you choose a configuration?",
                yes: "A configuration was selected or no choice was needed.", no: "You left the chooser without selecting one." }, config, "The base view tool closes without placing a view.", cancel);
        flow.operation("Prepare the model and viewing direction.", custom);
    }
    else {
        flow.operation("Prepare the drawing for this tool.", source);
    }
    const sent = flow.chain(dispatch.start, !!custom);
    const entry = registered.get(name);
    if (!sent) {
        if (entry)
            flow.add("unknown", `Possible receiver · ${entry.callback}`, entry.source, "Name match only");
        return flow.finish("We couldn’t confirm how the request reaches the drawing.", entry?.source ?? source, "unknown");
    }
    flow.check({ question: "Did the drawing accept the request?", yes: "The tool can start.",
        no: "The drawing didn’t accept the request." }, sent, "The drawing tool doesn’t start.");
    if (entry) {
        flow.add("action", `${name} → ${entry.callback}`, entry.source, "Yes · registration");
        const result = viewPlacement(flow, entry, index) ?? tablePlacement(flow, entry, index);
        if (result)
            return result;
    }
    sketchInputs(flow, command, index);
    const finish = site(`${handler}::onSubEnd`, /if\s*\(reason\s*==\s*eCompleted\)\s*\{\s*AcCoreServer::get\(\)->completeAcadCommand\(/);
    if (!finish)
        return flow.finish("The remaining drawing steps aren’t visible here.", entry?.source ?? source, "unknown");
    flow.check({ question: "Did the tool finish normally?", yes: "The tool reported completion.",
        no: "The tool stopped before it reported completion." }, finish, "The finish request is skipped.");
    flow.operation("Ask the drawing to finish the operation.", finish);
    flow.chain(dispatch.complete);
    const repeat = site(`${command.definition}::${command.definition}`, /\bautoRepeat\(true\)/);
    const restart = site("DrawingCmd::onEnd", /commandDefinition\(\)->executeCommand\(\*pContext\)/);
    if (repeat && restart)
        flow.add("action", "The same tool can be offered again", restart, "Auto-repeat", [repeat, restart]);
    return flow.finish("The tool has finished. The final drawing isn’t verified here.", finish, "neutral", !!(repeat && restart));
}
export function nativeExperiences(files, flows, diagnostics) {
    const commands = nativeCommands(files, diagnostics);
    if (!commands.length)
        return [];
    const index = evidence(files, commands);
    const dispatch = drawingDispatch(files, flows.filter(f => f.id.startsWith("ipc:")));
    const entrances = actionMenus(files, commands);
    return commands.map(command => {
        const item = describe(command, index, dispatch);
        const paths = entrances.get(command.id);
        if (item?.trace && paths)
            item.trace.entrances = paths;
        return item;
    })
        .filter(item => item !== undefined)
        .sort((a, b) => b.paths.length - a.paths.length || a.title.localeCompare(b.title));
}
