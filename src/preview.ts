import type { ExperiencePath, NumericRule } from "../shared.js";

function inRange(value: number) {
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

// Missing is not zero, nor is it a "no" answer to a numeric question.
function evaluate(rule: NumericRule, value: number | undefined): boolean | undefined {
  if (rule.op === "present") return value !== undefined;
  if (rule.op === "not") {
    const answer = evaluate(rule.rule, value);
    return answer === undefined ? undefined : !answer;
  }
  if (rule.op === "and" || rule.op === "or") {
    if (!rule.rules.length) return;
    const all = rule.op === "and";
    for (const part of rule.rules) {
      const answer = evaluate(part, value);
      if (answer !== all) return answer;
    }
    return all;
  }
  if (value === undefined) return;
  if (rule.op === "whole") return Number.isInteger(value);
  if (!("value" in rule) || !inRange(rule.value)) return;
  switch (rule.op) {
    case "lt": return value < rule.value;
    case "le": return value <= rule.value;
    case "eq": return value === rule.value;
    case "ne": return value !== rule.value;
    case "ge": return value >= rule.value;
    case "gt": return value > rule.value;
  }
}

export function matchPath(paths: ExperiencePath[], input: string): number {
  const text = input.trim();
  let value: number | undefined;
  if (text) {
    if (!/^-?(?:\d+|\d*\.\d+)$/.test(text)) return -1;
    value = Number(text);
    if (!inRange(value) || (Number.isInteger(value) && /\.\d*[1-9]/.test(text))) return -1;
  }
  let match = -1;
  nextPath: for (const [index, path] of paths.entries()) {
    let checked = false;
    for (const step of path.steps) {
      if (step.kind === "operation") continue;
      if (!step.rule) return -1;
      checked = true;
      const answer = evaluate(step.rule, value);
      if (answer === undefined && value !== undefined) return -1;
      if (answer !== step.answer) continue nextPath;
    }
    if (!checked || path.status === "unknown" || !path.result.trim() || match !== -1) return -1;
    match = index;
  }
  return match;
}

export function exampleFor(paths: ExperiencePath[], index: number, near?: number): string | undefined {
  if (!paths[index]) return;
  const hasTarget = near !== undefined && inRange(near);
  const target = hasTarget ? near : 1;
  const bounds = new Set([0, 1, target]);
  function collect(rule: NumericRule) {
    if ("value" in rule && inRange(rule.value)) bounds.add(rule.value);
    if ("rules" in rule) rule.rules.forEach(collect);
    if (rule.op === "not") collect(rule.rule);
  }
  for (const path of paths) {
    for (const step of path.steps) if (step.kind === "check" && step.rule) collect(step.rule);
  }
  // Include adjacent integers for strict limits and midpoints for narrow open intervals.
  const candidates = new Set(bounds);
  for (const bound of bounds) {
    candidates.add(Math.ceil(bound) - 1);
    candidates.add(Math.floor(bound) + 1);
  }
  const sorted = [...candidates].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) candidates.add((sorted[i - 1] + sorted[i]) / 2);

  const ranked = [...candidates].sort((a, b) => {
    const whole = Number(Number.isInteger(b)) - Number(Number.isInteger(a));
    const distance = Math.abs(a - target) - Math.abs(b - target);
    return hasTarget ? distance || whole : whole || distance;
  });
  for (const candidate of ranked) {
    // String() switches to exponent notation for very small numbers.
    const text = Math.abs(candidate) < 1e-6 && candidate !== 0
      ? candidate.toLocaleString("en-US", { maximumSignificantDigits: 17 }) : String(candidate);
    if (matchPath(paths, text) === index) return text;
  }
  if (matchPath(paths, "") === index) return "";
}

export function alternative(paths: ExperiencePath[], current: number, stepIndex: number): number {
  const steps = paths[current]?.steps;
  const step = steps?.[stepIndex];
  if (step?.kind !== "check") return -1;
  const prefix = JSON.stringify(steps.slice(0, stepIndex));
  const rank = { success: 3, neutral: 2, stopped: 1, unknown: 0 };
  let best = -1;
  for (const [index, path] of paths.entries()) {
    const other = path.steps[stepIndex];
    if (other?.kind !== "check" || other.question !== step.question || other.answer === step.answer
      || JSON.stringify(other.rule) !== JSON.stringify(step.rule)
      || JSON.stringify(path.steps.slice(0, stepIndex)) !== prefix) continue;
    if (best === -1 || rank[path.status] > rank[paths[best].status]) best = index;
  }
  return best;
}
