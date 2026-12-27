import type { Flow, Step } from "../shared.js";

// `folder` is the menu path an entry came from, kept when folders are collapsed.
type Action = { flow: Flow; label: string; folder: string; step?: Step; detail?: string; options?: ActionBranch };
export type ActionBranch = { children: Map<string, ActionBranch>; items: Action[] };

function branch(): ActionBranch {
  return { children: new Map(), items: [] };
}

function insert(root: ActionBranch, path: string[], item: Action) {
  let parent = root;
  for (const segment of path) {
    if (!parent.children.has(segment)) parent.children.set(segment, branch());
    parent = parent.children.get(segment)!;
  }
  if (!parent.items.some(i => i.flow === item.flow && i.step === item.step && i.label === item.label)) {
    const duplicate = parent.items.find(i => i.label === item.label);
    if (duplicate) {
      duplicate.detail ??= duplicate.flow.id.split(":").at(-1);
      item.detail ??= item.flow.id.split(":").at(-1);
    }
    parent.items.push(item);
  }
}

const normalize = (text: string) => text.toLowerCase().replace(/[\s-]+/g, " ").trim();

// A choice can be a destination itself and expose more choices.
function nestOptions(parent: ActionBranch) {
  for (const child of parent.children.values()) nestOptions(child);
  for (const item of parent.items) {
    const child = parent.children.get(item.label);
    if (child) {
      item.options = child;
      parent.children.delete(item.label);
    }
  }
}

const finishLast = (a: Action, b: Action) => Number(a.label.startsWith("Finish ")) - Number(b.label.startsWith("Finish "));

// A folder holding one entry is replaced by that entry, keeping the folder's name.
export function collapseSingles({ children, items }: ActionBranch): ActionBranch {
  const result = branch();
  result.items = items.map(item => item.options ? { ...item, options: collapseSingles(item.options) } : item);
  for (const [name, child] of children) {
    const next = collapseSingles(child);
    if (next.items.length + next.children.size !== 1) {
      result.children.set(name, next);
      continue;
    }
    for (const [sub, inner] of next.children) result.children.set(`${name} / ${sub}`, inner);
    for (const item of next.items) result.items.push({ ...item, detail: [name, item.detail].filter(Boolean).join(" · ") });
  }
  result.items.sort(finishLast);
  return result;
}

export function containsStep(parent: ActionBranch, id: string): boolean {
  return parent.items.some(i => i.step?.id === id || (i.options && containsStep(i.options, id)))
    || [...parent.children.values()].some(child => containsStep(child, id));
}

// Each entrance is a link, never a copy of the graph or a new execution path.
export function actionTree(flows: Flow[], filter: string) {
  const root = branch();
  const active = new Set<string>();
  const commands = new Map(flows.filter(f => f.id.startsWith("command:")).map(f => [f.id, f]));
  const query = normalize(filter);
  for (const flow of commands.values()) {
    const match = query ? flow.steps.find(s => normalize(s.label).includes(query)) : undefined;
    const paths = flow.entrances?.length ? flow.entrances : [["Other actions"]];
    for (const path of paths) {
      // Sketch editors share their primary geometry tools. Keep secondary
      // panels grouped, but expose the tools directly beside Finish.
      const direct = path[1] === "Create" && /^(View Sketch|Sheet Sketch|Border|Title Block|Sketch Symbol)$/.test(path[0]);
      const entrance = direct ? [path[0], ...path.slice(2)] : path;
      const folder = entrance.join(" / ");
      const title = normalize([...path, flow.name].join(" "));
      const titleHit = title.includes(query);
      const options = branch();
      const matchingPaths = new Set<string>();
      if (!titleHit) for (const option of flow.options ?? []) {
        const target = commands.get(option.flow ?? flow.id);
        const step = target?.steps.find(s => s.id === option.step);
        if (!step || (!`${title} ${normalize(option.path.join(" "))}`.includes(query)
          && !normalize(step.label).includes(query))) continue;
        for (let i = 1; i <= option.path.length; i++) matchingPaths.add(JSON.stringify(option.path.slice(0, i)));
      }
      for (const option of flow.options ?? []) {
        if (!titleHit && !matchingPaths.has(JSON.stringify(option.path))) continue;
        const label = option.path.at(-1);
        const target = commands.get(option.flow ?? flow.id);
        const step = target?.steps.find(s => s.id === option.step);
        if (!label || !target || !step) continue;
        insert(options, option.path.slice(0, -1), { flow: target, label, folder, step });
      }
      const hasOptions = !!(options.items.length || options.children.size);
      if (!titleHit && !match && !hasOptions) continue;
      if (hasOptions) nestOptions(options);
      const step = !titleHit && !hasOptions ? match : undefined;
      insert(root, entrance, { flow, label: flow.name, folder, step, detail: step?.label, options: hasOptions ? options : undefined });
      active.add(flow.id);
    }
  }
  const order = ["Drawing", "Marking Menu", "View Sketch", "Sheet Sketch", "Border", "Title Block"];
  const rank = (name: string) => name === "Other actions" ? Infinity : order.includes(name) ? order.indexOf(name) : order.length;
  root.children = new Map([...root.children].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)));
  for (const group of root.children.values()) group.items.sort(finishLast);
  return { root, active, count: active.size };
}
