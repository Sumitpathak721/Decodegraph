import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openProject } from "../server/project.js";
import type { ExperiencePath, ExperienceStep, NumericRule } from "../shared.js";
import { alternative, exampleFor, matchPath } from "../src/preview.js";

function check(rule?: NumericRule, answer = true, question = "Valid?"): ExperienceStep {
  return { kind: "check", question, answer, explanation: String(answer), rule };
}

function path(...steps: ExperienceStep[]): ExperiencePath {
  return { steps, status: "neutral", result: "Done." };
}

test("booking previews actual form and server outcomes without running the booking", async () => {
  const project = await openProject(fileURLToPath(new URL("../example", import.meta.url)));
  const booking = (await project()).experiences?.find(flow => flow.title === "Reserve seats");
  assert.ok(booking);
  const { paths } = booking;
  assert.deepEqual(["", "0", "-1", "1.5", "5", "4", "3"].map(input => matchPath(paths, input)),
    [0, 1, 1, 1, 2, 3, 4]);
  assert.deepEqual(paths.map((_, i) => exampleFor(paths, i)), ["", "0", "5", "4", "1"]);
  assert.equal(exampleFor(paths, 4, 4), "3");
  assert.equal(exampleFor(paths, 4, 5), "3");
  assert.equal(paths[matchPath(paths, "4")].result, "Not enough seats available.");
  const send = paths[4].steps.findIndex(step => step.kind === "operation");
  assert.ok(send >= 0);
  assert.equal(alternative(paths, 4, send), -1);
  assert.equal(alternative(paths, 4, send + 1), 2);
  assert.equal(alternative(paths, 2, send + 1), 4);
  assert.equal(alternative(paths, 0, 0), 4);
});

test("plain decimals, nested rules and inverted answers reflect the question's truth", () => {
  const rule: NumericRule = { op: "not", rule: { op: "or", rules: [
    { op: "lt", value: -0.5 }, { op: "gt", value: 0.5 }, { op: "eq", value: 0 },
  ] } };
  const paths = [path(check(rule, false)), path(check(rule))];
  assert.deepEqual(["-1", "-.5", "0", ".2", "0.50", "0.51"].map(value => matchPath(paths, value)),
    [0, 1, 0, 1, 1, 0]);
  assert.equal(exampleFor(paths, 1, -1), "-0.5");
  assert.equal(exampleFor(paths, 1, 0.3), "0.3");
  assert.equal(matchPath([path(check({ op: "ne", value: 0 }))], "0"), -1);
});

test("missing input needs an explicit presence check, never a failed numeric comparison", () => {
  const zero: NumericRule = { op: "eq", value: 0 };
  assert.equal(matchPath([path(check(zero)), path(check(zero, false))], ""), -1);
  const paths = [path(check({ op: "present" }, false)), path(check(zero))];
  assert.equal(matchPath(paths, ""), 0);
  assert.equal(matchPath(paths, "0"), 1);
  assert.equal(exampleFor(paths, 0, 0), "");
  for (const input of ["NaN", "Infinity", "-", ".", "1e2", "0xff", "1+2", "2px", "9".repeat(400),
    "9007199254740992", "-9007199254740992", "9007199254740991.1"]) {
    assert.equal(matchPath([path(check({ op: "present" }))], input), -1, input);
  }
});

test("overlaps, unreachable results, unmodelled checks and unknown outcomes give no example", () => {
  const low = check({ op: "le", value: 2 });
  const high = check({ op: "ge", value: 3 });
  for (const paths of [
    [path(low), path(low)], [path(low, high)], [path(check())], [path()],
    [{ ...path(low), status: "unknown" as const }], [{ ...path(low), result: "" }],
  ]) {
    assert.equal(matchPath(paths, "1"), -1);
    assert.equal(exampleFor(paths, 0), undefined);
  }
  assert.equal(exampleFor([], -1), undefined);
  assert.equal(matchPath([path(low), path(high)], "2.5"), -1);
});

test("examples use strict, narrow and non-integral boundaries and verify uniqueness", () => {
  const paths = [path(check({ op: "gt", value: 20.1 }), check({ op: "lt", value: 20.2 })),
    path(check({ op: "eq", value: 20.15 }))];
  assert.equal(matchPath(paths, "20.15"), -1);
  const example = exampleFor(paths, 0);
  assert.ok(example);
  assert.equal(matchPath(paths, example), 0);
  assert.equal(exampleFor(paths, 1), undefined);
  assert.equal(exampleFor([path(check({ op: "eq", value: 1e-7 }))], 0), "0.0000001");
});

test("alternatives respect every prior operation and answer, and the exact question", () => {
  const send: ExperienceStep = { kind: "operation", text: "Send." };
  const first = check(undefined, true, "Signed in?");
  const other = check(undefined, false);
  const stopped = { ...path(first, send, other), status: "stopped" as const };
  const paths = [path(first, send, check()), path(first, { ...send, text: "Retry." }, other),
    path(check(undefined, false, "Signed in?"), send, other),
    path(first, send, check(undefined, false, "Confirmed?"))];
  assert.equal(alternative(paths, 0, 2), -1);
  assert.equal(alternative([...paths, stopped], 0, 2), 4);
  assert.equal(alternative([...paths, stopped, path(first, send, other)], 0, 2), 5);
  assert.equal(alternative(paths, -1, 2), -1);
});
