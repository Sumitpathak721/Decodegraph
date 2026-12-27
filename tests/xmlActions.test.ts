import assert from "node:assert/strict";
import test from "node:test";
import type { ActionBinding } from "../server/userActions.js";
import { xmlActions } from "../server/xml.js";

function actions(files: Record<string, string>) {
  const result: ActionBinding[] = [];
  xmlActions(new Map(Object.entries(files)), action => result.push(action));
  return result;
}

test("XML and XAML require a visible control label and an explicit binding", () => {
  const files: Record<string, string> = {
    "Layout.xml": `<menu xmlns:android="http://schemas.android.com/apk/res/android">
      <item android:title="Open" android:onClick="openFile"/>
      <Button Text="Print" onClick="printPage"/>
    </menu>`,
    "Page.XAML": `<Page xmlns:ui="urn:controls">
      <ui:Button Click="Save_Click">Save &amp; close</ui:Button>
      <MenuItem Header="Export" Command="{Binding Path=ExportCommand}"/>
      <Button Content="Clear" Command="{Binding ClearCommand}" CommandParameter="unrelated"/>
    </Page>`,
  };
  const result = actions(files);
  assert.deepEqual(result.map(a => [a.title, a.handler]), [
    ["Open", "openFile"], ["Print", "printPage"], ["Save & close", "Save_Click"],
    ["Export", undefined], ["Clear", undefined],
  ]);
  for (const { group, source: { file, start, end, line } } of result) {
    assert.equal(group, "Interface");
    assert.equal(line, files[file].slice(0, start).split("\n").length);
    assert.match(files[file].slice(start, end), /^<(?:item|Button|ui:Button|MenuItem)\b.*>$/);
  }
  assert.doesNotMatch(JSON.stringify(result), /unrelated/);
});

test("only direct named MSBuild targets survive, without hooks, commands or property values", () => {
  const project = `<Project InitialTargets="Setup; Verify">
    <Target Name="PackRelease"><Exec Command="unrelated"/></Target>
    <Target Name="Setup"/><Target Name="verify"/><Target Name="BeforeBuild"/>
    <Target Name="Generate" BeforeTargets="Build"/><Target Name="Cleanup" AfterTargets="Build"/>
    <Target Name="$(Custom)"/><Target Name="_Internal"/><Target Name="ApiKey"/>
    <ItemGroup><Target Name="Nested"/></ItemGroup>
  </Project>`;
  const files = ["csproj", "vcxproj", "fsproj", "vbproj"].map(ext => `App.${ext}`);
  const result = actions(Object.fromEntries([...files, "App.xml"].map(file => [file, project])));
  assert.deepEqual(result.map(a => [a.source.file, a.group, a.title]), files.map(f => [f, "Build targets", "Pack Release"]));
  assert.doesNotMatch(JSON.stringify(result), /unrelated/);
});

test("plist only reads direct shortcut item titles, consuming each key once", () => {
  const title = "<key>UIApplicationShortcutItemTitle</key>";
  const plist = `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist><dict>${title}<string>Outside</string>
      <key>UIApplicationShortcutItems</key><array>
        <dict><key>UIApplicationShortcutItemType</key><string>Other</string>
          ${title}<string>New &amp; recent</string>
          <key>Details</key><dict>${title}<string>Nested</string></dict>
        </dict>
        <dict>${title}<true/><string>Unpaired</string></dict>
        <dict>${title}<string>Secret token</string></dict>
        <dict>${title}<string>Archive</string></dict>
      </array></dict></plist>`;
  const result = actions({ "Info.plist": plist });
  assert.deepEqual(result.map(a => [a.group, a.title]), [["App shortcuts", "New & recent"], ["App shortcuts", "Archive"]]);
  assert.doesNotMatch(JSON.stringify(result), /Outside|Other|Nested|Unpaired|Secret/);
});

test("skip arbitrary config, dynamic labels and handlers, malformed files and unsupported DTDs", () => {
  const button = `<Button Content="Print" Click="PrintPage"/>`;
  assert.deepEqual(actions({
    "Config.xml": `<config><setting Click="Set" Text="Value"/><!-- ${button} --><Button Text="No click"/></config>`,
    "Unsafe.xaml": `<Page>
      <Button Click="Print()" Content="Print"/><Button Click="Save" Content="{Binding User}"/>
      <Button Click="Save" Content="Password"/><Button Click="ApiKey" Content="Show"/>
      <Button Click="Save" Content="Authorization"/><Button Content="Run" Command="{Binding SomeToken}"/>
      <Button Click="Save">Label<Value>Other</Value></Button>
      <Button Command="Run this" Content="Run"/><Button Click="${"x".repeat(65)}" Content="Open"/>
    </Page>`,
    "Broken.xml": `<Page>${button}</Wrong>`,
    "Rejected.xaml": `<!DOCTYPE Page SYSTEM "file:///ignored"><Page>${button}</Page>`,
    "Other.plist": `<plist>${button}</plist>`,
    "Bad.csproj": `<Project><Target Name="Run"/></Missing>`,
    "Other.txt": button,
  }), []);
});

test("cap action output per file and snapshot, but still validate the remainder", () => {
  const buttons = `<Button Content="Print" Click="PrintPage"/>`.repeat(201);
  const page = `<Page>${buttons}</Page>`;
  assert.equal(actions({ "Page.xml": page, "Bad.xml": `<Page>${buttons}</Bad>` }).length, 200);
  assert.equal(actions(Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`${i}.xml`, page]))).length, 4000);
});
