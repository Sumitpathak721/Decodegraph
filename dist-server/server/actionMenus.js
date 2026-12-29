import { SaxesParser } from "saxes";
// Parse before joining: malformed resources must not contribute partial paths.
function xml(text) {
    const document = { name: "", attrs: {}, children: [] };
    const stack = [document];
    const parser = new SaxesParser();
    parser.on("doctype", () => { throw new Error("Unsupported DTD"); });
    parser.on("opentag", tag => {
        if (stack.length > 24)
            throw new Error("Excessive menu nesting");
        const node = { name: tag.name, attrs: tag.attributes, children: [] };
        stack.at(-1).children.push(node);
        stack.push(node);
    });
    parser.on("closetag", () => { stack.pop(); });
    try {
        parser.write(text).close();
        return document.children[0];
    }
    catch {
        return undefined;
    }
}
function words(id) {
    return id.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
}
function caption({ attrs }) {
    const text = attrs._LCLZText?.trim();
    if (!text)
        return words((attrs.Id ?? "").replace(/(?:Panel|Tab)$/, ""));
    return /^[A-Z ]+$/.test(text) ? text.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()) : text;
}
function buttons(node, path, add, finishes) {
    for (const child of node.children) {
        const id = child.attrs.Id;
        if (child.name === "Button" && id && !finishes.has(id))
            add(id, path);
        if (child.name === "Controls" || child.name === "PanelDropdown")
            buttons(child, path, add, finishes);
        if (child.name === "DropDownButton" && caption(child))
            buttons(child, [...path, caption(child)], add, finishes);
    }
}
function toolbar(bar, add) {
    const tabs = bar.children.filter(node => node.name === "Tab");
    // The base tab also lists all contextual finish buttons in one hidden panel.
    const finishes = new Set(tabs.map(t => t.attrs.ContextualFinishId).filter(Boolean));
    const panels = new Map();
    for (const panel of bar.children) {
        if (panel.name === "Panel" && panel.attrs.Id)
            panels.set(panel.attrs.Id, panel);
    }
    for (const tab of tabs) {
        const { Id, Panels, ContextualFinishId } = tab.attrs;
        // Both sketch tabs are localized as "SKETCH".
        const name = Id === "ViewSketchTab" ? "View Sketch" : Id === "SketchTab" ? "Sheet Sketch" : caption(tab);
        if (!name)
            continue;
        if (ContextualFinishId)
            add(ContextualFinishId, [name]);
        for (const key of new Set(Panels?.split(";"))) {
            const panel = panels.get(key.trim());
            if (panel && caption(panel))
                buttons(panel, [name, caption(panel)], add, finishes);
        }
    }
}
function items(menu, path, add) {
    for (const item of menu.children) {
        if (item.name !== "MenuItem")
            continue;
        if (item.attrs.Id)
            add(item.attrs.Id, path);
        const label = item.children.find(c => c.name === "LOC")?.attrs._LCLZText ??
            item.attrs.Text?.replace(/^LOCID=/, "") ?? item.attrs._LCLZText;
        if (label?.trim())
            items(item, [...path, label.trim()], add);
    }
}
export function actionMenus(files, commands) {
    const result = new Map();
    const byKey = new Map();
    for (const command of commands) {
        const key = command.menuId;
        if (key)
            byKey.set(key, byKey.has(key) ? null : command);
    }
    function append(command, path) {
        const paths = result.get(command.id) ?? [];
        if (paths.length >= 128 || paths.some(p => p.length === path.length && p.every((s, i) => s === path[i])))
            return;
        paths.push(path);
        result.set(command.id, paths);
    }
    const add = (key, path) => {
        const command = byKey.get(key);
        if (command)
            append(command, path);
    };
    for (const file of [...files.keys()].filter(f => /(?:^|[/\\])(?:TabToolbars|MarkingMenus)\.xml$/i.test(f)).sort()) {
        const root = xml(files.get(file));
        if (!root)
            continue;
        for (const node of root.children) {
            if (root.name === "Toolbars" && node.name === "CommandToolbar")
                toolbar(node, add);
            if (root.name === "Toolbars" && node.name === "Toolbar" && caption(node))
                buttons(node, [caption(node)], add, new Set());
            if (root.name !== "Menus" || node.name !== "MarkingMenu" || !node.attrs.EnvId)
                continue;
            const environment = words(node.attrs.EnvId.replace(/^Fusion/, "").replace(/Environment$/, ""));
            for (const menu of node.children) {
                if (menu.name !== "Menu")
                    continue;
                const path = ["Marking Menu", environment || node.attrs.EnvId];
                if (menu.attrs.TypeId && menu.attrs.TypeId !== "BaseMenu")
                    path.push(words(menu.attrs.TypeId));
                items(menu, path, add);
            }
        }
    }
    // GeometryCmd exposes registered parameter variants (e.g. ArcCenter, "_C")
    // of the same drawing tool. Never infer a marking-menu entry or share finish
    // buttons just because two definitions use the same AutoCAD command.
    for (const tool of ["Arc", "Circle"]) {
        const base = byKey.get(`FusionDrawing${tool}Command`);
        if (base?.handler !== "GeometryCmd" || !base.command)
            continue;
        for (const [key, variant] of byKey) {
            if (!variant?.registration || !variant.param || result.get(variant.id)?.some(path => path[0] !== "Marking Menu") ||
                !key.startsWith(`FusionDrawing${tool}`) || variant.handler !== base.handler ||
                variant.command?.name !== base.command.name)
                continue;
            for (const path of result.get(base.id) ?? []) {
                if (path[0] !== "Marking Menu")
                    append(variant, path);
            }
        }
    }
    return result;
}
