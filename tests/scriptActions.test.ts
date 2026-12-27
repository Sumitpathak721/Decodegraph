import assert from "node:assert/strict";
import test from "node:test";
import { parseExtra } from "../server/extraLanguages.js";
import { parseWindows, windowsFile } from "../server/windowsScripts.js";
import type { ActionBinding } from "../server/userActions.js";

function actions(file: string, text: string) {
  const files = new Map([[file, text]]);
  const found: ActionBinding[] = [];
  const parse = windowsFile(file) ? parseWindows : parseExtra;
  const result = parse(files, action => found.push(action));
  assert.deepEqual(result, parse(files));
  assert.doesNotMatch(JSON.stringify(found), /hidden|password|secret/i);
  for (const { source, target, group, title } of found) {
    assert.equal(source.file, file);
    assert.ok(group && title && source.start >= 0 && source.start < source.end && source.end <= text.length);
    assert.equal(source.line, text.slice(0, source.start).split("\n").length);
    assert.equal(target, undefined);
  }
  return found;
}

test("C# actions use the event registration and input spans, not the containing method", () => {
  const code = `// 🛒
class Form {
  void Setup() { save.Click += OnSave; cancel.Click += new EventHandler(this.OnCancel); }
  void OnSave() { System.Console.ReadLine(); }
  void OnCancel() {}
}`;
  const found = actions("Form.cs", code);
  assert.deepEqual(found.map(a => a.handler), ["OnSave", "OnCancel", undefined]);
  assert.deepEqual(found.map(({ source }) => code.slice(source.start, source.end)),
    ["save.Click += OnSave", "cancel.Click += new EventHandler(this.OnCancel)", "System.Console.ReadLine()"]);
  for (const ext of ["csx", "cake"]) {
    assert.deepEqual(actions(`build.${ext}`, '#load "hidden"\nConsole.ReadLine();').map(a => a.source.line), [2]);
  }
});

test("HTTP routes and interactive input across Ruby, PHP, Go and Bash", () => {
  const ruby = actions("app.rb", `get '/hidden' do\n  name = gets.chomp\nend\nSTDIN.gets\nputs 1 if gets == 'ok'`);
  assert.deepEqual(ruby.map(a => a.source.line), [1, 2, 4, 5]);
  const php = actions("form.phtml", `<?php
Route::post('/hidden', function () { return $_POST["password"]; });
$name = readline("hidden");
$app->get('/hidden', function () { return filter_input(INPUT_GET, 'hidden'); });`);
  assert.deepEqual(php.map(a => a.source.line), [2, 2, 3, 4, 4]);
  const go = actions("app.go", `package main
func main() { http.HandleFunc("/hidden", save); fmt.Scanln(&password) }
func save() {}
`);
  assert.deepEqual(go.map(a => a.handler), ["save", undefined]);
  assert.deepEqual(actions("run.bash", `read -rp "hidden" password\nselect item in hidden other; do break; done`)
    .map(a => a.source.line), [1, 2]);
});

test("Windows prompts reuse command, function and conditional parsing", () => {
  for (const ext of ["PS1", "psm1"]) {
    const found = actions(`run.${ext}`, `function Ask {\r\n  $password = (READ-HOST "hidden" -AsSecureString)\r\n}\r\nAsk`);
    assert.deepEqual(found.map(a => a.source.line), [2]);
  }
  for (const ext of ["cmd", "BAT"]) {
    const found = actions(`run.${ext}`, `@choice /c YN /m "hidden"\nif errorlevel 2 set /P "password=hidden"`);
    assert.deepEqual(found.map(a => a.source.line), [1, 2]);
  }
});

test("no triggers from entry points, literals, comments, unrelated calls or redirected input", () => {
  for (const [file, text] of Object.entries({
    "app.cs": `class C { static void Main() { var s = "x.Click += Foo"; file.ReadLine(); x.Click -= Foo; } }`,
    "app.csx": `// Console.ReadLine()\nConsole.WriteLine("Console.ReadLine()");`,
    "app.rb": `# gets\nputs "gets"\nconfig.get('/hidden') { 1 }\nfile.gets\ngets = 1\nputs gets`,
    "app.php": `<?php /* readline(); */ echo '$_GET["x"]'; echo "$_POST[x]"; $_POST['x'] = 1; Config::get('a'); $app->get('config', 'default');`,
    "app.go": `package main\nfunc main() { println("fmt.Scan()"); log.Scan() /* http.HandleFunc("/", fn) */ }\n`,
    "app.sh": `# read x\necho 'read x'\ncat file | read x\nread y < file\nread z <<< "data"\nfor x in a b; do :; done`,
    "app.ps1": `# Read-Host\n<# Read-Host #>\nWrite-Output 'Read-Host'\n$x = @"\nRead-Host\n"@\nInvoke-Job Read-Host`,
    "app.psm1": `function Read-Host { return 1 }\nRead-Host`,
    "app.cmd": `@rem choice\n:: set /p x=\necho choice & echo "set /p"\nset /p x=<file\nchoice /?`,
    "bad.cs": `Console.ReadLine(); class Bad {`,
    "bad.psm1": `Read-Host\nfunction Bad {`,
  })) assert.deepEqual(actions(file, text), [], file);
});
