import assert from "node:assert/strict";
import test from "node:test";
import { buildFile, buildGraph } from "../server/buildGraph.js";
import { partition, projectFlows } from "../server/sections.js";
import { parseXml, xmlFile } from "../server/xml.js";
import type { Flow, Source } from "../shared.js";

function analyze(input: Record<string, string>, diagnostics: string[] = []) {
  const flows = buildGraph(new Map(Object.entries(input)), diagnostics);
  const ids = new Set<string>();
  function check(id: string, source?: Source) {
    assert.ok(id.startsWith("build:") && !ids.has(id), id);
    ids.add(id);
    if (!source) return;
    const text = input[source.file];
    assert.ok(source.start >= 0 && source.start < source.end && source.end <= text.length);
    assert.equal(source.line, text.slice(0, source.start).split("\n").length);
  }
  for (const flow of flows) {
    check(flow.id);
    const steps = new Set(flow.steps.map(step => step.id));
    for (const step of flow.steps) {
      check(step.id, step.source);
      assert.deepEqual(step.fields, []);
      if (step.opens) assert.ok(flows.some(other => other.id === step.opens));
    }
    for (const edge of flow.edges) {
      assert.ok(steps.has(edge.from) && steps.has(edge.to));
      assert.ok(edge.source && !edge.field);
      check(edge.id, edge.source);
    }
  }
  return flows;
}

function relation(flow: Flow, from: string, label: RegExp, to: string) {
  const steps = new Map(flow.steps.map(step => [step.id, step.label]));
  const edge = flow.edges.find(edge => steps.get(edge.from) === from && label.test(edge.label!)
    && steps.get(edge.to) === to);
  assert.ok(edge, `${from} → ${to} (${label})`);
  return edge.source!;
}

test("recognizes build inputs by basename or extension only", () => {
  for (const file of ["CMakeLists.txt", "dir/CMakeLists.TXT", "src\\cMaKeLiStS.txt", "lib.CMAKE",
    "App.sln", "A.csproj", "B.fsproj", "C.vbproj", "D.VCXPROJ"]) assert.ok(buildFile(file));
  for (const file of ["OtherCMakeLists.txt", "foo.cmake.in", "foo.cs", "main.txt", "x.sln.bak"]) assert.ok(!buildFile(file));
  assert.deepEqual(analyze({ "code.cs": "class A {}" }), []);
});

test("starts at the root CMakeLists and links Neutron directories to files, not to sibling targets", () => {
  const root = "CMakeLists.txt", doc = "FusionDoc/CMakeLists.txt";
  const input = {
    "AcFusionDoc/CMakeLists.txt": "project(AcFusionDoc)",
    [doc]: `set(PARTS "Server/FusionDoc;UI/FusionDocUI")
NEUTRON_ADD_SUBDIRECTORIES(\${PARTS} #[=[ SkipMe ]=] Server/FusionDoc)
if(MSVC)
  neutron_add_subdirectories("\${CMAKE_CURRENT_SOURCE_DIR}/Translator/Drawing Translator")
endif()`,
    "FusionDoc/Server/FusionDoc/CMakeLists.txt": "set(MY_TARGET_NAME NaFusionDoc)",
    "FusionDoc/UI/FusionDocUI/CMakeLists.txt": "set(MY_TARGET_NAME NaFusionDocUI)",
    "FusionDoc/Translator/Drawing Translator/CMakeLists.txt": "project(Translator)",
    [root]: `project(Publish)
if(BUILD_PUBLISH)
  neutron_add_subdirectories(
    FusionDoc # IgnoreMe
    AcFusionDoc \${UNKNOWN} $ENV{HOME} /absolute/path
  )
endif()`,
  };
  const [overview, commands, , details] = analyze(input);
  assert.equal(overview.steps[0].label, root);
  assert.equal(commands.id, `build:file:${root}`);
  assert.equal(overview.edges.length, 7); // Five directories, two target hints.
  const children = (file: string) => overview.edges.filter(edge => edge.source!.file === file)
    .map(edge => overview.steps.find(step => step.id === edge.to)!);
  assert.deepEqual(children(root).map(step => step.label), [doc, "AcFusionDoc/CMakeLists.txt"]);
  assert.deepEqual(children(doc).map(step => step.label), [
    "FusionDoc/Server/FusionDoc/CMakeLists.txt", "FusionDoc/UI/FusionDocUI/CMakeLists.txt",
    "FusionDoc/Translator/Drawing Translator/CMakeLists.txt",
  ]);
  for (const file of [root, doc]) {
    for (const child of children(file)) {
      assert.equal(child.kind, "entry");
      assert.equal(child.source.file, child.label);
      assert.equal(child.opens, `build:file:${child.label}`);
      relation(overview, file, /^declared neutron_add_subdirectories$/, child.label);
    }
  }
  assert.equal(commands.steps[2].opens, undefined);
  assert.equal(details.steps[3].opens, children(doc)[2].opens);
  for (const step of overview.steps) delete step.opens;
  assert.deepEqual(buildGraph(new Map(Object.entries(input)), [], true), [overview]);
});

test("resolves declared sibling dependencies to local targets even before their files or alongside packages", () => {
  const [overview] = analyze({
    "CMakeLists.txt": "neutron_use_prebuilt(FusionCore)\nfind_package(Core)",
    "App/CMakeLists.txt": `set(MY_TARGET_NAME App)
set(MY_DEPENDENCIES Core Core FusionCore::UI \${UNKNOWN} PRIVATE)
add_dependencies(App CopyFiles)`,
    "Lib/CMakeLists.txt": "set(MY_TARGET_NAME Core)\ninclude(CommonFooter)",
    "Tools/CMakeLists.txt": "set(tgt CopyFiles)\nneutron_add_copy_files_target(TARGET ${tgt} SRC_FILES hidden.cpp)",
  });
  relation(overview, "CMakeLists.txt", /neutron_use_prebuilt/, "FusionCore");
  relation(overview, "FusionCore::UI", /namespace.*unverified/, "FusionCore");
  relation(overview, "Tools/CMakeLists.txt", /declared target/, "CopyFiles");
  relation(overview, "App", /add_dependencies/, "CopyFiles");
  const deps = overview.edges.filter(edge => edge.label === "declared MY_DEPENDENCIES");
  assert.equal(deps.length, 2);
  const core = overview.steps.find(step => step.label === "Core" && step.source.file === "Lib/CMakeLists.txt")!;
  assert.ok(deps.some(edge => edge.to === core.id && edge.source!.line === 2));
  assert.ok(overview.edges.some(edge => edge.label === "declared find_package" && edge.to !== core.id));
  assert.doesNotMatch(JSON.stringify(overview), /hidden\.cpp|UNKNOWN|PRIVATE/);
});

test("resolves published target conventions, declarations, aliases and local files across the snapshot", () => {
  const root = `\ufeff# 🧰\r\nproject(Suite)
SET(MY_TARGET_NAME "\${PROJECT_NAME}UI")
include(Common)
include("\${CMAKE_CURRENT_LIST_DIR}/tools.cmake")
add_subdirectory(lib binary EXCLUDE_FROM_ALL)
set(DEPS "Core;Core::Alias")
target_link_libraries(\${MY_TARGET_NAME} PRIVATE
  \${DEPS} PUBLIC CoreViewRpc debug Foo::UI optimized Bar)
acad_json_rpc(CoreViewRpc SOURCE hidden.cs)
add_adsk_dependencies_to_target(TARGET \${MY_TARGET_NAME}
  DEPENDENCIES Framework::Data)
add_dependencies(\${MY_TARGET_NAME} Assets)`;
  const flows = analyze({
    "CMakeLists.txt": root,
    "lib/CMakeLists.txt": "add_library(Core STATIC a.cc)\nadd_library(Core::Alias ALIAS Core)",
    "cmake/Common.cmake": "add_custom_target(Assets COMMAND privateCommand)",
    "tools.cmake": "message(STATUS otherInfo)",
  });
  const [overview, commands] = flows;
  assert.equal(flows.length, 5);
  assert.equal(overview.kind, "architecture");
  assert.match(overview.name, /declared/i);
  assert.equal(commands.kind, "logic");
  assert.equal(commands.scope?.language, "cmake");
  assert.equal(commands.edges.length, commands.steps.length - 1);
  assert.equal(overview.steps.find(s => s.label === "CMakeLists.txt")!.opens, commands.id);
  assert.equal(commands.steps.find(s => s.label.includes("Common"))!.opens, flows[3].id);
  relation(overview, "CMakeLists.txt", /include/i, "cmake/Common.cmake");
  relation(overview, "CMakeLists.txt", /include/i, "tools.cmake");
  relation(overview, "CMakeLists.txt", /subdirectory/i, "lib/CMakeLists.txt");
  for (const lib of ["Core", "Core::Alias", "CoreViewRpc", "Foo::UI", "Bar"]) {
    const ref = relation(overview, "SuiteUI", /link/i, lib);
    assert.equal(root.slice(ref.start, ref.end), root.slice(root.indexOf("target_link"), root.indexOf("\nacad")));
  }
  relation(overview, "Core::Alias", /alias/i, "Core");
  relation(overview, "SuiteUI", /depend/i, "Assets");
  relation(overview, "SuiteUI", /depend/i, "Framework::Data");
  assert.equal(overview.steps.find(s => s.label === "Core")!.source.file, "lib/CMakeLists.txt");
  assert.doesNotMatch(JSON.stringify(flows), /hidden\.cs|privateCommand|otherInfo|PRIVATE|optimized|DEPENDENCIES/);
});

test("balances nested CMake syntax, hides values and never treats quoted or commented commands as declarations", () => {
  const source = String.raw`#[==[ add_library(Phantom) ]==]
message(") \" add_library(Fake)" [=[) find_package(False)]=] a\)b)
if((A OR B) AND C)
  add_executable(app main.cpp) # target_link_libraries(app Ghost)
endif()
find_package(Foo CONFIG REQUIRED)
FetchContent_Declare(bar GIT_REPOSITORY https://nobody:private@invalid GIT_TAG dontShow)
FetchContent_MakeAvailable(bar)
set(API_KEY confidential)
target_link_libraries(app Foo::Foo bar -Wl,hidden $<IF:$<BOOL:1>,A;Leak;B,C> ${"${API_KEY}"} ${"${UNKNOWN}"})
message("unterminated) add_library(Imaginary)`;
  const diagnostics: string[] = [];
  const flows = analyze({ "top.cmake": source }, diagnostics);
  const [overview, commands] = flows;
  relation(overview, "top.cmake", /find_package/i, "Foo");
  relation(overview, "top.cmake", /fetchcontent_declare/i, "bar");
  relation(overview, "app", /link/i, "Foo::Foo");
  relation(overview, "Foo::Foo", /namespace.*unverified/i, "Foo");
  relation(overview, "app", /link/i, "bar");
  assert.equal(commands.steps[1].kind, "decision");
  assert.match(diagnostics.join(""), /top\.cmake:11/);
  assert.doesNotMatch(JSON.stringify({ flows, diagnostics }),
    /Phantom|Fake|False|Ghost|Imaginary|Leak|private@|dontShow|API_KEY|confidential|hidden|UNKNOWN|unterminated\)/);
});

test("prefers an explicit target to a name hint, and local aliases to possible package matches", () => {
  const [overview] = analyze({ "CMakeLists.txt": `set(MY_TARGET_NAME App)
add_executable(\${MY_TARGET_NAME} main.cc)
find_package(Foo)
add_library(Foo::Local ALIAS App)
target_link_libraries(App Foo::Local)` });
  const declaration = relation(overview, "CMakeLists.txt", /declared target/, "App");
  assert.equal(declaration.line, 2);
  assert.equal(overview.steps.find(step => step.label === "App")?.source.line, 2);
  assert.equal(overview.edges.filter(edge => edge.label === "declared target").length, 2);
  assert.ok(!overview.edges.some(edge => edge.label?.includes("namespace")));
});

test("preserves ambiguous target hints and prefers declarations over uses in either file order", () => {
  const entries = Object.entries({
    "CMakeLists.txt": "neutron_add_subdirectories(App A B C D Uses)",
    "App/CMakeLists.txt": "add_executable(App)\ntarget_link_libraries(App Shared Solo Explicit)",
    "Uses/CMakeLists.txt": "target_link_libraries(Solo External)\nadd_dependencies(Shared External)",
    "A/CMakeLists.txt": "set(MY_TARGET_NAME Shared)\nset(MY_TARGET_NAME Explicit)",
    "B/CMakeLists.txt": "set(MY_TARGET_NAME Shared)",
    "C/CMakeLists.txt": "set(MY_TARGET_NAME Solo)\nset(MY_TARGET_NAME Solo)",
    "D/CMakeLists.txt": "add_library(Explicit)",
  });
  for (const order of [entries, [...entries].reverse()]) {
    const files = new Map(order);
    const [build] = analyze(Object.fromEntries(files));
    const target = (name: string) => build.steps.find(step => step.label === name)!;
    const owners = (name: string) => build.edges
      .filter(edge => edge.to === target(name).id && /^(declared|referenced) target$/.test(edge.label!))
      .map(edge => edge.source!.file).sort();
    assert.deepEqual(owners("Shared"), ["A/CMakeLists.txt", "B/CMakeLists.txt"]);
    assert.equal(target("Shared").opens, undefined);
    assert.deepEqual(owners("Solo"), ["C/CMakeLists.txt"]);
    assert.equal(target("Solo").opens, "build:file:C/CMakeLists.txt");
    assert.deepEqual(owners("Explicit"), ["D/CMakeLists.txt"]);
    const [projects] = projectFlows(partition(files), build);
    const labels = new Map(projects.steps.map(step => [step.id, step.label]));
    assert.deepEqual(projects.edges.filter(edge => edge.label === "depends on")
      .map(edge => [labels.get(edge.from), labels.get(edge.to)]), [
      ["App/CMakeLists.txt", "C/CMakeLists.txt"], ["App/CMakeLists.txt", "D/CMakeLists.txt"],
    ]);
  }
});

test("uses solution and project-relative paths, including Windows separators and namespaced XML", () => {
  const project = `\ufeff<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003">\r\n<!-- 💡 -->
    <ItemGroup>
      <ProjectReference
        Include="..\\Utils\\Util.fsproj" />
      <PackageReference Include="Modern.Json" Version="hidden" />
      <ProjectReference Include="$(External)\\Dynamic.csproj" />
    </ItemGroup>
  </Project>`;
  const flows = analyze({
    "src/App.sln": `Project("{A}") = "display", "App\\Main.csproj", "{B}"\nEndProject`,
    "src/App/Main.csproj": project,
    "src/Utils/Util.fsproj": `<Project><ItemGroup><ProjectReference Include="../VB/Lib.vbproj"/></ItemGroup></Project>`,
    "src/VB/Lib.vbproj": "<Project />",
  });
  const [overview] = flows;
  assert.equal(flows.length, 5);
  assert.equal(flows[1].scope?.language, "dotnet");
  relation(overview, "src/App.sln", /project/i, "src/App/Main.csproj");
  const ref = relation(overview, "src/App/Main.csproj", /ProjectReference/i, "src/Utils/Util.fsproj");
  assert.equal(project.slice(ref.start, ref.end), `<ProjectReference\n        Include="..\\Utils\\Util.fsproj" />`);
  relation(overview, "src/App/Main.csproj", /PackageReference/i, "Modern.Json");
  relation(overview, "src/Utils/Util.fsproj", /ProjectReference/i, "src/VB/Lib.vbproj");
  assert.doesNotMatch(JSON.stringify(flows), /hidden|display|Dynamic|External/);
});

test("routes MSBuild XML through build diagrams only, including native projects and references", () => {
  const files = {
    "App.sln": `Project("{A}") = "Native", "src\\App.vcxproj", "{B}"`,
    "src/App.vcxproj": `<Project><ItemGroup><ProjectReference Include="../Lib.csproj"/></ItemGroup></Project>`,
    "Lib.csproj": `<Project><ItemGroup><ProjectReference Include="src\\Core.VCXPROJ"/></ItemGroup></Project>`,
    "src/Core.VCXPROJ": `<Project><ItemGroup><PackageReference Include="Core.Utils"/></ItemGroup></Project>`,
    "F.fsproj": "<Project/>", "V.vbproj": "<Project/>",
  };
  for (const file of Object.keys(files)) assert.equal(xmlFile(file), file !== "App.sln");
  const parsed = parseXml(new Map(Object.entries(files)));
  assert.deepEqual(parsed.logic, []);
  assert.deepEqual(parsed.steps, []);
  const [overview, ...details] = analyze(files);
  assert.equal(details.length, Object.keys(files).length);
  assert.equal(overview.edges.length, 4);
  relation(overview, "App.sln", /Solution project/, "src/App.vcxproj");
  relation(overview, "src/App.vcxproj", /ProjectReference/, "Lib.csproj");
  relation(overview, "Lib.csproj", /ProjectReference/, "src/Core.VCXPROJ");
  relation(overview, "src/Core.VCXPROJ", /PackageReference/, "Core.Utils");
  assert.equal(details[1].steps[1].opens, details[2].id);
});

const plistDtd = `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`;

test("XML, XAML and text plists expose opening tags and hierarchy without attribute or text values", () => {
  const files = new Map([
    ["ui/Page.XAML", `\ufeff<!-- 💡 -->\r\n<Page xmlns:x="hidden">\r\n<Grid><x:Panel\r\n Title="private"/></Grid><Grid/></Page>`],
    ["Info.plist", `<?xml version="1.0"?>\n${plistDtd}\n<plist version="1.0"><dict><key>hidden</key><string>private</string></dict></plist>`],
    ["menus/TabToolbars.xml", `<Toolbars><Toolbar Id="hidden"><Button/></Toolbar></Toolbars>`],
    ["data.XML", `<data a="private">&amp;<![CDATA[hidden]]></data>`],
  ]);
  for (const file of files.keys()) assert.ok(xmlFile(file));
  for (const file of ["xml", "App.xaml.cs", "x.xml.bak", "a.plist/b", "Core.vcxproj.filters"]) assert.ok(!xmlFile(file));
  const parsed = parseXml(files);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.fields, []);
  assert.doesNotMatch(JSON.stringify(parsed), /hidden|private|apple\.com/);
  assert.equal(parsed.logic.length, files.size);
  for (const flow of parsed.logic) {
    assert.equal(flow.scope?.language, "xml");
    assert.equal(parsed.steps.find(s => s.opens === flow.id)?.source.file, flow.scope?.module);
    for (const { source, fields } of flow.steps) {
      const text = files.get(source.file)!;
      assert.equal(source.line, text.slice(0, source.start).split("\n").length);
      assert.match(text.slice(source.start, source.end), /^<[^<]+>$/);
      assert.deepEqual(fields, []);
    }
    for (const edge of flow.edges) assert.deepEqual(edge.source, flow.steps.find(s => s.id === edge.to)?.source);
  }
  const [xaml, plist] = parsed.logic;
  const [page, grid, panel, sibling] = xaml.steps;
  assert.deepEqual(xaml.steps.map(s => s.label), ["<Page>", "<Grid>", "<x:Panel>", "<Grid>"]);
  assert.deepEqual(xaml.edges.map(e => [e.from, e.to]), [[page.id, grid.id], [grid.id, panel.id], [page.id, sibling.id]]);
  assert.deepEqual(plist.steps.map(s => s.label), ["<plist>", "<dict>", "<key>", "<string>"]);
});

test("rejects malformed XML, unsupported plists and arbitrary DTDs without retaining partial trees", () => {
  const files = new Map([
    ["bad.xml", `<Partial><Child/></Mismatch>`],
    ["bad.xaml", `<!DOCTYPE Page SYSTEM "file:///unreadable"><Page/>`],
    ["custom.plist", plistDtd.replace("apple.com", "unreadable") + "<plist/>"],
    ["subset.plist", plistDtd.replace(">", ` [<!ENTITY hidden "private">]>`) + "<plist>&hidden;</plist>"],
    ["entity.plist", `${plistDtd}<plist>&hidden;</plist>`],
    ["wrong.plist", `${plistDtd}<Partial/>`],
    ["binary.plist", "bplist00\u0000"],
    ["deep.xml", "<a>".repeat(150) + "</a>".repeat(150)],
    ["broken.xml", `<Partial>${"<Child/>".repeat(250)}</Mismatch>`],
    ["good.plist", "<plist><array/></plist>"],
  ]);
  const parsed = parseXml(files);
  assert.equal(parsed.diagnostics.length, files.size - 1);
  assert.deepEqual(parsed.steps.map(s => s.source.file), ["good.plist"]);
  assert.equal(parsed.logic.length, 1);
  assert.doesNotMatch(JSON.stringify(parsed), /Partial|Mismatch|Child|unreadable|hidden|private/);
});

test("bounds XML trees per file and snapshot without dangling edges", () => {
  const files = new Map<string, string>();
  for (let i = 0; i < 30; i++) files.set(`${i}.xml`, `<root>${"<item/>".repeat(250)}</root>`);
  const { logic, diagnostics } = parseXml(files);
  assert.equal(logic.reduce((n, f) => n + f.steps.length, 0), 4000);
  assert.match(diagnostics.at(-1)!, /limit/);
  for (const flow of logic) {
    assert.equal(flow.steps.length, 200);
    assert.equal(flow.edges.length, 199);
    const ids = new Set(flow.steps.map(s => s.id));
    assert.ok(flow.edges.every(e => ids.has(e.from) && ids.has(e.to)));
  }
});

test("rejects DTDs and malformed XML without publishing partial references or error text", () => {
  const diagnostics: string[] = [];
  const flows = analyze({
    "Bad.csproj": `<!DOCTYPE Project [<!ENTITY x SYSTEM "file:///unreadable">]><Project>&x;</Project>`,
    "Broken.fsproj": `<Project><ItemGroup><PackageReference Include="Phantom"/></ItemGroup></Mismatch>`,
    "Good.vbproj": "<Project/>",
  }, diagnostics);
  assert.equal(diagnostics.length, 2);
  assert.doesNotMatch(JSON.stringify({ flows, diagnostics }), /unreadable|Phantom|Mismatch/);
  assert.ok(flows.some(flow => flow.scope?.module === "Good.vbproj"));
});

test("reports truncated build diagrams, including a single oversized link declaration", () => {
  const diagnostics: string[] = [];
  const names = Array.from({ length: 2100 }, (_, index) => `Lib${index}`).join(" ");
  const [overview, , project] = buildGraph(new Map([
    ["CMakeLists.txt", `target_link_libraries(App ${names})`],
    ["App.csproj", `<Project><ItemGroup>${'<PackageReference Include="Pkg"/>'.repeat(1100)}</ItemGroup></Project>`],
  ]), diagnostics);
  assert.equal(diagnostics.filter(message => message.includes("limit")).length, 2);
  assert.equal(overview.edges.filter(edge => edge.label?.includes("link")).length, 2000);
  assert.equal(project.steps.length, 1000);
});

test("applies the per-file reference limit across multi-directory declarations", () => {
  const diagnostics: string[] = [];
  const names = Array.from({ length: 2100 }, (_, i) => `sub/Lib${i}`).join(" ");
  const [overview] = buildGraph(new Map([
    ["CMakeLists.txt", `add_subdirectory(first binary EXCLUDE_FROM_ALL)\nneutron_add_subdirectories(${names})`],
  ]), diagnostics);
  assert.match(diagnostics.join(" "), /limit/);
  assert.equal(overview.edges.length, 2000);
  assert.equal(overview.steps.at(-1)?.label, "Lib1998");
});

test("overview mode keeps cross-file and implicit target links without drilldowns", () => {
  const files = new Map([
    ["App/CMakeLists.txt", `set(MY_TARGET_NAME App)
include(Common)
acad_json_rpc(CoreViewRpc SOURCE hidden.cs)
target_link_libraries(\${MY_TARGET_NAME} PRIVATE CoreViewRpc Lib)
add_adsk_dependencies_to_target(TARGET App DEPENDENCIES Framework::Data)`],
    ["cmake/Common.cmake", "set(option hidden)"],
    ["Lib/CMakeLists.txt", "add_library(Lib STATIC a.cc)"],
    ["App.csproj", `<Project><ItemGroup><ProjectReference Include="Lib.fsproj"/></ItemGroup></Project>`],
    ["Lib.fsproj", "<Project/>"],
  ]);
  const [full] = buildGraph(files, []);
  const flows = buildGraph(files, [], true);
  for (const step of full.steps) delete step.opens;
  assert.deepEqual(flows, [full]);
  relation(flows[0], "App", /link/, "CoreViewRpc");
  relation(flows[0], "App", /depend/, "Framework::Data");
  assert.deepEqual(buildGraph(new Map(), [], true), []);
});

test("caps commands and edges across files even when declarations reuse the same target", () => {
  const files = new Map(Array.from({ length: 12 }, (_, i) => [`${i}.cmake`, "add_library(Core STATIC a.cc)\n".repeat(1000)]));
  for (const overviewOnly of [true, false]) {
    const diagnostics: string[] = [];
    const [overview, ...drilldowns] = buildGraph(files, diagnostics, overviewOnly);
    assert.equal(overview.edges.length, 6000);
    assert.equal(drilldowns.reduce((count, flow) => count + flow.steps.length, 0), overviewOnly ? 0 : 8000);
    assert.match(diagnostics.join(" "), /limit/);
  }
});

test("bounds fan-out and diagnostic floods without dangling edges or clobbering existing messages", () => {
  const files = new Map<string, string>();
  for (let i = 0; i < 100; i++) files.set(`bad${i}.csproj`, "<Project>");
  for (let i = 0; i < 10; i++) {
    const names = Array.from({ length: 1800 }, (_, n) => `Lib${i}_${n}`).join(" ");
    files.set(`${i}.cmake`, `target_link_libraries(App ${names})`);
  }
  for (const overviewOnly of [true, false]) {
    const diagnostics = ["prior"];
    const [overview, ...drilldowns] = buildGraph(files, diagnostics, overviewOnly);
    assert.equal(diagnostics[0], "prior");
    assert.ok(diagnostics.length <= 33);
    assert.match(diagnostics.at(-1)!, /limit/);
    const ids = new Set(overview.steps.map(step => step.id));
    assert.equal(ids.size, 3000);
    assert.ok(overview.edges.every(edge => ids.has(edge.from) && ids.has(edge.to)));
    assert.ok(overview.steps.every(step => !step.opens || drilldowns.some(flow => step.opens === flow.id)));
  }
});
