import assert from "node:assert/strict";
import test from "node:test";
import { parseWindows, windowsFile } from "../server/windowsScripts.js";

function parse(file: string, text: string) {
  const files = new Map([[file, text]]);
  const result = parseWindows(files);
  assert.deepEqual(result, parseWindows(files));
  assert.deepEqual(result.fields, []);
  const names = new Map(result.steps.map(s => [s.id, s.label]));
  for (const flow of result.logic) {
    const ids = new Set(flow.steps.map(s => s.id));
    assert.equal(ids.size, flow.steps.length);
    for (const edge of flow.edges) assert.ok(ids.has(edge.from) && ids.has(edge.to));
  }
  for (const step of [...result.steps, ...result.logic.flatMap(f => f.steps)]) {
    assert.equal(step.scope?.module, file);
    const { start, end, line } = step.source;
    assert.ok(start >= 0 && end <= text.length && start < end);
    assert.equal(line, text.slice(0, start).split("\n").length);
    if (step.opens) assert.ok(result.logic.some(flow => flow.id === step.opens));
  }
  assert.doesNotMatch(JSON.stringify(result), /hidden|fake/i);
  return { ...result, links: result.links.map(e => [names.get(e.from), e.label, names.get(e.to)]) };
}

test("Windows extensions are case-insensitive and match only the final suffix", () => {
  for (const ext of ["CMD", "bat", "Ps1", "psM1"]) assert.equal(windowsFile(`a/b.${ext}`), true);
  for (const path of ["ps1", "x.ps1.bak", "a.bat/x", "foo.psd1", "x.sh"]) {
    assert.equal(windowsFile(path), false);
    assert.deepEqual(parseWindows(new Map([[path, "exit"]])).steps, []);
  }
});

test("CMD branches, case-insensitive calls, goto, fallthrough and exits", () => {
  const result = parse("build.CMD", [
    "\uFEFF@echo off", ":: 🧭 call :Fake", "@rem (goto fake)", "if /i \"%1\"==\"hidden\" goto DONE",
    "call :bUIld hidden", "exit /b 1", "call :Fake", ":Build", "if not exist \"hidden\" (",
    "  goto :EOF", ") else (", "  echo ^& call :Fake", ")", ":Done", "exit", "goto fake",
  ].join("\r\n"));
  assert.deepEqual(result.diagnostics, []);
  const [main, build] = result.logic;
  assert.equal(main.scope?.language, "cmd");
  assert.deepEqual(result.entries, [result.steps[0]]);
  assert.deepEqual(result.links, [
    ["build.CMD", "goto", ":Done"], ["build.CMD", "calls", ":Build"], [":Build", "falls through", ":Done"],
  ]);
  assert.deepEqual(main.steps.map(s => s.kind), ["entry", "action", "decision", "result", "action", "result"]);
  assert.deepEqual(main.edges.map(e => e.label), [undefined, undefined, "Yes", "No", undefined]);
  assert.equal(main.steps[4].opens, build.id);
  assert.equal(build.steps[2].kind, "result");
  assert.ok(!build.edges.some(e => e.from === build.steps[2].id));
});

test("BAT ignores quoted or continued command arguments and diagnoses unresolved jumps", () => {
  const result = parse("a.bat", [
    'echo "hidden & goto fake" & call :Run', 'echo hidden ^', 'call :Fake', 'goto %hidden%',
    'call :Run', ':Run', 'if errorlevel 1 goto :missing', 'call :%hidden%', 'exit /b',
  ].join("\n"));
  assert.deepEqual(result.links, [["a.bat", "calls", ":Run"]]);
  assert.equal(result.diagnostics.length, 3);
  assert.match(result.diagnostics[0], /dynamic/i);
  assert.match(result.diagnostics[1], /unresolved/i);
});

test("PowerShell tracks function blocks, nested conditions, returns and calls", () => {
  const result = parse("jobs.PS1", [
    "# 🧭 function Fake {", "function Invoke-Job($hidden)", "{", "  if (Test-Ready) {",
    "    if ($hidden) { return }", "    & run-job -Name 'hidden'", "  } elseif ($false) { throw 'hidden' }",
    "  else { exit 1 }", "  return; Fake", "}", "function Test-Ready { return $true }",
    "function Run-Job { Write-Output hidden }", "$hidden = INVOKE-job 'hidden'",
  ].join("\r\n"));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.steps[1].scope?.language, "powershell");
  assert.deepEqual(result.links, [
    ["jobs.PS1", "calls", "Invoke-Job"], ["Invoke-Job", "calls", "Test-Ready"], ["Invoke-Job", "calls", "Run-Job"],
  ]);
  const flow = result.logic[1];
  assert.equal(flow.steps.filter(s => s.kind === "decision").length, 3);
  assert.equal(flow.steps.filter(s => s.kind === "result").length, 4);
  assert.equal(flow.edges.filter(e => e.label === "No").length, 3);
  assert.equal(flow.steps[1].opens, result.steps[2].opens);
  assert.equal(flow.steps.at(-1)?.source.line, 9);
});

test("PowerShell strings, comments, escapes and here-strings never declare or call functions", () => {
  const result = parse("m.psm1", [
    "<# <# comment #> function Fake { #>", "function Work {", "  'it''s }; Work'; \"hidden `\"; Work\"",
    "  Write-Output `; Work `# `} hidden", "  Write-Output `", "    Work", "  $hidden = @'",
    "function Fake { Work }", "'@", "  $hidden = @\"", "Work; }", "\"@", "}", "Work # Fake",
  ].join("\n"));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.links, [["m.psm1", "calls", "Work"]]);
  assert.equal(result.steps.length, 2);
});

test("literal PowerShell call operators resolve only declared names, never interpolated strings", () => {
  const result = parse("ops.ps1", [
    "function Run-Task { return }", "& 'run-task' hidden", "& \"Run-$hidden\"", "& 'hidden'",
  ].join("\n"));
  assert.deepEqual(result.links, [["ops.ps1", "calls", "Run-Task"]]);
  assert.equal(result.diagnostics.length, 1);
  assert.match(result.diagnostics[0], /dynamic/i);
});

test("CMD inline else consumes the false path without inventing a fallthrough", () => {
  const result = parse("go.cmd", [
    "echo building (hidden)", "if defined X (goto end) else exit /b", "call :end", ":end", "exit /b",
  ].join("\n"));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.links, [["go.cmd", "goto", ":end"]]);
  assert.deepEqual(result.logic[0].edges.map(e => e.label), [undefined, undefined, "Yes", "No"]);
});

test("dynamic calls, nested definitions and ambiguous names stay unresolved and file-local", () => {
  const result = parse("m.ps1", [
    "function Job { function Nested { Job }; Nested }", "function job { }", "Job", "& $hidden",
    ". 'hidden'", "Invoke-Expression $hidden", "$x = { Job }",
  ].join("\n"));
  assert.deepEqual(result.links, []);
  assert.match(result.diagnostics.join("\n"), /dynamic/i);
  assert.match(result.diagnostics.join("\n"), /ambiguous/i);
  assert.match(result.diagnostics.join("\n"), /nested/i);
  const files = new Map([["x.ps1", "function Start-X { return }"], ["y.ps1", "Start-X"]]);
  assert.deepEqual(parseWindows(files).links, []);
});

test("malformed or excessive nesting fails locally without interpreting partial input", () => {
  const result = parseWindows(new Map([
    ["bad.ps1", "function Fake { 'hidden"], ["bad.bat", "if defined X (\ngoto :Fake"],
    ["deep.ps1", "if ($x) {".repeat(10000)], ["ok.cmd", "exit /b"],
  ]));
  assert.deepEqual(result.steps.map(s => s.label), ["ok.cmd"]);
  assert.equal(result.diagnostics.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /hidden|fake/i);
});
