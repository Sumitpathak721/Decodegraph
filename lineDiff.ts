import { diffArrays } from "diff";
import type { ChangeRange, Source, Step } from "./shared.js";

export function statusAt(ranges: ChangeRange[] | undefined, source: Pick<Source, "start" | "end">): Step["change"] {
  if (!ranges) return;
  let low = 0, high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ranges[mid][1] <= source.start) low = mid + 1;
    else high = mid;
  }
  const range = ranges[low];
  if (!range || range[0] >= source.end) return;
  return range[2] === "added" && range[0] <= source.start && range[1] >= source.end ? "added" : "modified";
}

// Prefer distinctive shared identifiers over shared types and keywords when
// a replacement hunk also contains insertions. Match each old line only once.
function replacements(before: string[], after: string[]) {
  const count = Math.min(before.length, after.length);
  const matched = new Set<number>();
  if (count && before.length < after.length) {
    const words = (line: string) => new Set(line.slice(0, 1024).match(/[\p{L}_$][\p{L}\p{N}_$]*/gu));
    const old = new Map<string, number[]>();
    before.forEach((line, i) => {
      for (const word of words(line)) {
        const rows = old.get(word) ?? [];
        rows.push(i);
        old.set(word, rows);
      }
    });
    const candidates: { i: number; j: number; score: number }[] = [];
    after.forEach((line, j) => {
      const scores = new Map<number, number>();
      for (const word of words(line)) {
        const rows = old.get(word);
        if (!rows || rows.length > 32) continue;
        for (const i of rows) scores.set(i, (scores.get(i) ?? 0) + 1 / rows.length);
      }
      for (const [i, score] of scores) candidates.push({ i, j, score });
    });
    const used = new Set<number>();
    for (const { i, j } of candidates.sort((a, b) => b.score - a.score)) {
      if (used.has(i) || matched.has(j)) continue;
      used.add(i);
      matched.add(j);
    }
  }
  for (let j = 0; matched.size < count; j++) matched.add(j);
  return after.map((_, j) => matched.has(j) ? "modified" as const : "added" as const);
}

export function lineChanges(before: string[], after: string[], deletedBefore?: Set<number>): Step["change"][] {
  const chunks = diffArrays(before, after, { maxEditLength: 512 });
  if (!chunks) {
    // Bound work on large rewrites and reserve exact occurrences, including duplicates.
    const counts = new Map<string, number>();
    for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
    const unmatched: number[] = [];
    after.forEach((line, index) => {
      const n = counts.get(line) ?? 0;
      if (!n) unmatched.push(index);
      else counts.set(line, n - 1);
    });
    const removed = before.filter(line => {
      const n = counts.get(line)!;
      if (!n) return false;
      counts.set(line, n - 1);
      return true;
    });
    const result = Array<Step["change"]>(after.length).fill(undefined);
    const statuses = replacements(removed, unmatched.map(i => after[i]));
    unmatched.forEach((index, i) => { result[index] = statuses[i]; });
    return result;
  }
  const result: Step["change"][] = [];
  let removed: string[] = [];
  for (const chunk of chunks) {
    if (chunk.removed) {
      removed = chunk.value;
      continue;
    }
    if (chunk.added) {
      for (const status of replacements(removed, chunk.value)) result.push(status);
    } else {
      if (removed.length) deletedBefore?.add(result.length);
      for (let i = 0; i < chunk.count; i++) result.push(undefined);
    }
    removed = [];
  }
  return result;
}
