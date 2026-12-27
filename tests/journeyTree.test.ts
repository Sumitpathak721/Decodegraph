import assert from "node:assert/strict";
import test from "node:test";
import type { ExperiencePath, ExperienceStep } from "../shared.js";
import { buildJourneyTree, chartPadding, layoutJourney, pathFor } from "../src/journeyTree.js";

const check = (answer: boolean, question = "Signed in?"): ExperienceStep =>
  ({ kind: "check", question, answer, explanation: answer ? "You’re signed in." : "Sign in first." });
const operation: ExperienceStep = { kind: "operation", text: "Load your account." };

test("checks share the question, then branch on the outgoing answer with original path indices", () => {
  const paths: ExperiencePath[] = [
    { steps: [check(false)], status: "stopped", result: "Sign in." },
    { steps: [check(true), operation, check(false, "Verified?")], status: "stopped", result: "Verify." },
    { steps: [check(true), operation, check(true, "Verified?")], status: "success", result: "Welcome." },
  ];
  const start = buildJourneyTree("Open account", paths);
  assert.equal(start.text, "Open account");
  assert.equal(start.children.length, 1);
  const [question] = start.children;
  assert.equal(question.answer, undefined);
  assert.deepEqual(question.indices, [0, 1, 2]);
  const [no, yes] = question.children;
  assert.equal(no.answer, false);
  assert.equal(no.text, "Sign in.");
  assert.equal(yes.answer, true);
  assert.equal(yes.text, operation.text);
  assert.deepEqual(yes.indices, [1, 2]);
  assert.equal(pathFor(yes, paths, -1), 2);
  assert.equal(pathFor(yes, paths, 1), 1);
  assert.equal(pathFor(no, paths, 2), 0);
  const [verified] = yes.children;
  assert.equal(verified.answer, undefined);
  assert.deepEqual(verified.children.map(c => [c.answer, c.indices]), [[false, [1]], [true, [2]]]);
});

test("identical steps after a fork remain separate, including equal results and incomplete answers", () => {
  const paths: ExperiencePath[] = [true, false, true].map(answer => ({
    steps: [check(answer), operation, check(false)], status: "neutral", result: "Try again.",
  }));
  const [question] = buildJourneyTree("Start", paths).children;
  assert.deepEqual(question.children.map(child => child.indices), [[0, 2], [1]]);
  const repeated = question.children[0].children[0];
  assert.deepEqual(repeated.children.map(c => [c.answer, c.indices]), [[false, [0]], [false, [2]]]);
  assert.equal(question.children[1].children[0].children.length, 1);
});

test("same wording does not collapse different rules or a path with no checks", () => {
  const paths: ExperiencePath[] = [1, 2].map(value => ({
    steps: [{ kind: "check", question: "Enough?", answer: true, explanation: "Yes.",
      rule: { op: "ge", value } }], status: "success", result: "OK",
  }));
  paths.push({ steps: [], status: "unknown", result: "Unclear" });
  const root = buildJourneyTree("Start", paths);
  assert.deepEqual(root.children.map(c => c.kind), ["check", "check", "result"]);
  assert.equal(root.children[2].answer, undefined);
});

test("a sequence of early stops stays two columns wide, with room for wrapped results", () => {
  const paths: ExperiencePath[] = [
    { steps: [check(false)], status: "stopped", result: "Sign in." },
    { steps: [check(true), check(false, "Verified?")], status: "stopped", result: "Verify." },
    { steps: [check(true), check(true, "Verified?")], status: "success", result: "Welcome." },
  ];
  const root = buildJourneyTree("Start", paths);
  const sizes = new Map([[root.children[0].children[0].id, { height: 130 }]]);
  const { boxes, cardWidth } = layoutJourney(root, 580, sizes);
  const [start, first, stop, second, verify, welcome] = boxes;
  assert.equal(start.x, first.x);
  assert.equal(first.x, second.x);
  assert.equal(second.x, welcome.x);
  assert.ok(stop.x > first.x + cardWidth);
  assert.equal(stop.x, verify.x);
  assert.ok(second.y > stop.y + 130);
  assert.equal(boxes.filter(box => box.side).length, 2);
});

test("a fork with two continuing answers keeps every outcome under its own branch", () => {
  const paths: ExperiencePath[] = [true, false].flatMap(answer => [true, false].map(ready => ({
    steps: [check(answer), operation, check(ready, "Ready?")], status: "neutral" as const, result: "Done.",
  })));
  const root = buildJourneyTree("Start", paths);
  const { boxes } = layoutJourney(root, 580, new Map());
  const [yes, no] = boxes.filter(box => box.branch.kind === "operation");
  assert.ok(yes.x < no.x);
  assert.equal(yes.side || no.side, false);
  assert.deepEqual(boxes.filter(b => b.branch.kind === "result").map(b => b.branch.indices[0]).sort(), [0, 1, 2, 3]);
  assert.ok(boxes.every(box => box.branch.indices.every(i => pathFor(box.branch, paths, i) === i)));
});

test("all 11 booking nodes fit at natural scale on 320px, 375px and desktop screens", () => {
  const steps: ExperienceStep[] = [];
  const paths: ExperiencePath[] = [];
  for (const question of ["Filled in?", "Positive?", "Within limit?", "Available?"]) {
    if (question === "Within limit?") steps.push(operation);
    paths.push({ steps: [...steps, check(false, question)], status: "stopped", result: "Not sent." });
    steps.push(check(true, question));
  }
  paths.push({ steps, status: "success", result: "Confirmed." });
  const root = buildJourneyTree("Reserve seats", paths);
  // Phone widths exclude the page's two 14px insets and chart borders.
  for (const width of [320 - 30, 375 - 30, 830]) {
    const sizes = new Map(layoutJourney(root, width, new Map()).boxes.map(({ branch }) =>
      [branch.id, { height: width < 400 ? 102 : 62 }]));
    const layout = layoutJourney(root, width, sizes);
    assert.equal(layout.boxes.length, 11);
    assert.ok(layout.zoom >= 1);
    const innerWidth = width - 2 * chartPadding.x;
    const innerHeight = layout.chartHeight - chartPadding.top - chartPadding.bottom - 2;
    for (const { branch, x, y } of layout.boxes) {
      assert.ok((x + layout.cardWidth) * layout.zoom <= innerWidth);
      assert.ok((y + sizes.get(branch.id)!.height) * layout.zoom <= innerHeight);
    }
  }
});

test("extreme graphs bound the scroll area without shrinking or dropping steps", () => {
  const steps = Array<ExperienceStep>(80).fill(operation);
  const root = buildJourneyTree("Start", [{ steps, status: "neutral", result: "Done." }]);
  const layout = layoutJourney(root, 290, new Map());
  assert.equal(layout.boxes.length, 82);
  assert.ok(layout.zoom >= 1);
  assert.equal(layout.chartHeight, 1600);
});
