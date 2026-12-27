import type { ExperiencePath, ExperienceStep } from "../shared.js";

export type Branch = {
  id: string;
  kind: "start" | ExperienceStep["kind"] | "result";
  text: string;
  answer?: boolean;
  rule?: string;
  indices: number[];
  children: Branch[];
};

export function buildJourneyTree(action: string, paths: ExperiencePath[]): Branch {
  const root: Branch = { id: "start", kind: "start", text: action, indices: [], children: [] };
  let id = 0;
  paths.forEach(({ steps, result }, index) => {
    let parent = root;
    parent.indices.push(index);
    // An answer belongs to the edge *leaving* the question, not to the question itself.
    let answer: boolean | undefined;
    for (const step of steps) {
      const text = step.kind === "check" ? step.question : step.text;
      const rule = step.kind === "check" ? JSON.stringify(step.rule) : undefined;
      let child = parent.children.find(c => c.kind === step.kind && c.text === text
        && c.rule === rule && c.answer === answer);
      if (!child) {
        child = { id: String(++id), kind: step.kind, text, rule, answer, indices: [], children: [] };
        parent.children.push(child);
      }
      child.indices.push(index);
      parent = child;
      answer = step.kind === "check" ? step.answer : undefined;
    }
    // Even identical messages can lead to different follow-up screens.
    parent.children.push({ id: String(++id), kind: "result", text: result, answer, indices: [index], children: [] });
  });
  return root;
}

export function pathFor(branch: Branch, paths: ExperiencePath[], current: number) {
  if (branch.indices.includes(current)) return current;
  const rank = { success: 3, neutral: 2, stopped: 1, unknown: 0 };
  return branch.indices.reduce((best, index) => rank[paths[index].status] > rank[paths[best].status] ? index : best);
}

type Box = { branch: Branch; x: number; y: number; parent?: Branch; side: boolean };

export const chartPadding = { x: 8, top: 18, bottom: 56 };

// Early exits sit beside their check. Only forks with multiple continuing branches
// need separate subtrees; a long form with one error per field stays two columns wide.
export function layoutJourney(root: Branch, viewportWidth: number, sizes: ReadonlyMap<string, { height: number }>) {
  const gutter = viewportWidth < 520 ? 64 : 84;
  const available = viewportWidth - 2 * chartPadding.x;
  const column = root.indices.length === 1 ? available : Math.floor((available - gutter) / 2);
  const cardWidth = Math.max(96, Math.min(280, column));
  const boxes: Box[] = [];
  const height = (branch: Branch) => sizes.get(branch.id)?.height ?? 56;
  let bottom = 0;
  function place(branch: Branch, x: number, y: number, parent?: Branch) {
    const box: Box = { branch, x, y, parent, side: false };
    boxes.push(box);
    const children = branch.children;
    const exit = branch.kind === "check" && children.length === 2
      ? children.find(c => c.kind === "result" && c.answer === false) ?? children.find(c => c.kind === "result")
      : undefined;
    const row = Math.max(height(branch), exit ? height(exit) : 0);
    box.y += (row - height(branch)) / 2;
    bottom = Math.max(bottom, y + row);
    const side = exit && { branch: exit, x: 0, y: y + (row - height(exit)) / 2, parent: branch, side: true };
    if (side) boxes.push(side);
    const below = children.filter(child => child !== exit);
    const gap = branch.kind === "check" ? (below.length > 1 ? 90 : 56) : 34;
    let right = x;
    const centers = below.map(child => {
      const placed = place(child, right, y + row + gap, branch);
      right = placed.right + 32;
      return placed.x;
    });
    if (centers.length) box.x = (centers[0] + centers[centers.length - 1]) / 2;
    if (side) side.x = box.x + cardWidth + gutter;
    return { x: box.x, right: Math.max(right - 32, (side ?? box).x + cardWidth) };
  }
  const { right } = place(root, 0, 0);
  // Use page height for wrapped text rather than shrinking it to the window.
  // Oversized trees can still pan at 1:1 or use the explicit Fit control.
  const zoom = Math.max(1, Math.min(1.1, available / right));
  const chartHeight = Math.min(1600, Math.ceil(bottom * zoom) + chartPadding.top + chartPadding.bottom + 2);
  return { boxes, width: right, height: bottom, cardWidth, gutter, zoom, chartHeight };
}
