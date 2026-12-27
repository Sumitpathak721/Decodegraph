import assert from "node:assert/strict";
import test from "node:test";
import { desktopExperiences } from "../server/desktopExperiences.js";

function analyze(source: string) {
  return desktopExperiences(new Map([["private/Panel.cpp", source]]));
}

const panel = `
Panel::Panel() {
  connect(editor, &QLineEdit::editingFinished, this, &Panel::finish);
  connect(editor, &QLineEdit::textChanged, this, &Panel::checkTitle);
}
void Panel::begin() { editor->setText(display->toPlainText()); }
void Panel::checkTitle(const QString &value) {
  if (value.length() > 17 || Policy::get()->containsUnsupportedString(toString(value.toStdString().c_str()))) {
    editor->setStyleSheet("QLineEdit { border: 1px solid red; }");
    editor->setToolTip(value.length() > 17 ? "Use at most 17 characters." : "Please enter a valid folder name.");
  } else {
    editor->setToolTip("");
  }
}
void Panel::finish() {
  QString shortened = editor->text().left(12);
  if (shortened.isEmpty() || hasInvalidCharacters(shortened)) {
    oldTitle = display->toPlainText().toStdWString();
    editor->setText(QString::fromStdWString(oldTitle));
  } else {
    oldTitle = Ui::String(shortened.toStdWString());
    editor->setText(shortened);
  }
  notifyOwner();
}`;

test("typing and finishing an edit have distinct checks and visible effects", () => {
  const items = analyze(panel);
  assert.equal(items.length, 2);
  const [typing, finish] = items;
  assert.match(typing.title, /folder name/i);
  assert.match(finish.title, /finish.*folder name/i);
  for (const path of typing.paths) assert.deepEqual(path.next, [finish.id]);
  for (const path of finish.paths) assert.equal(path.next, undefined);
  for (const item of items) {
    assert.deepEqual(item.paths.map(p => p.steps.flatMap(s => s.kind === "check" ? s.answer : [])),
      [[true], [false, true], [false, false]]);
    assert.ok(item.paths.every(p => p.status === "neutral"));
    assert.equal(item.input, undefined);
  }
  assert.match(typing.paths[0].result, /Use at most 17/);
  assert.match(typing.paths[1].result, /Please enter a valid folder name/);
  assert.match(typing.paths[2].result, /hint.*(removed|cleared)/i);
  assert.match(JSON.stringify(typing.paths[1].steps), /characters.*allowed/i);
  assert.match(JSON.stringify(finish.paths[0].steps), /first 12 characters/i);
  assert.match(finish.paths[1].result, /displayed/i);
  assert.doesNotMatch(JSON.stringify(items), /Panel|private|notifyOwner|QLineEdit|Policy|shortened|saved|success|editor/);
});

test("matching labels cannot connect different widgets or panels", () => {
  const another = panel.replaceAll("Panel", "Another");
  const [first, second, finish, other, otherFinish] = analyze(panel
    .replace("Panel::Panel() {", `Panel::Panel() {
      connect(extra, &QLineEdit::textEdited, this, &Panel::extraHint);`)
    + `void Panel::extraHint(const QString& value) {
         if (value.isEmpty()) extra->setToolTip("Enter a folder name.");
       }` + another);
  assert.equal(first.title, second.title);
  assert.equal(first.paths[0].next, undefined);
  assert.deepEqual(second.paths[0].next, [finish.id]);
  assert.deepEqual(other.paths[0].next, [otherFinish.id]);
});

test("finishing cannot claim a reset from an unrelated label or a modified value", () => {
  for (const source of [
    panel.replace("display->toPlainText", "another->toPlainText"),
    panel.replace("oldTitle = Ui::String", "shortened = Ui::String"),
    panel.replace("editor->setText(shortened)", "other->setText(shortened)"),
  ]) {
    const items = analyze(source);
    assert.deepEqual(items.map(item => item.title), ["Edit the folder name"]);
    assert.ok(items[0].paths.every(path => !path.next));
  }
});

test("a missing else is not evidence of success; a single hint stays a single path", () => {
  const [item] = analyze(`
    Form::Form() { connect(box, &QLineEdit::textEdited, this, &Form::check); }
    void Form::check(const QString& name) {
      if (name.isEmpty()) box->setToolTip(tr("Enter a name."));
    }`);
  assert.equal(item.paths.length, 1);
  assert.equal(item.partial, true);
  assert.match(item.paths[0].result, /Enter a name/);
});

test("a button opens a menu with only the visible, directly added choices", () => {
  const source = `
    Window::Window() { connect(button, &QPushButton::clicked, this, &Window::openChoices); }
    void Window::openChoices() {
      QMenu choices;
      QString label = QString::fromStdWString(_LCLZ("FirstItem", "Open"));
      QAction* item = choices.addAction(label);
      choices.addAction(tr("Close"));
      if (QPushButton* trigger = qobject_cast<QPushButton*>(sender())) {
        choices.exec(position);
      }
    }`;
  const [menu] = analyze(source);
  assert.match(menu.action, /button/i);
  assert.match(menu.paths[0].result, /Open.*Close/);
  assert.doesNotMatch(JSON.stringify(menu), /FirstItem|Window|QMenu|trigger|openChoices/);
  assert.deepEqual(analyze(source.replace("choices.addAction(tr", "choices.clear(); choices.addAction(tr")), []);
  assert.deepEqual(analyze(source.replace("choices.exec(position);", "")), []);
});

test("button warnings show the visible message, not the call or message title", () => {
  const source = `
    Form::Form() {
      send->setText(tr("Continue"));
      QObject::connect(send, &QPushButton::clicked, this, &Form::validate);
    }
    void Form::validate() {
      if (entry->text().isEmpty()) {
        QMessageBox::warning(this, "InternalDebug", tr("Enter a name first."));
        return;
      }
    }`;
  const [item] = analyze(source);
  assert.match(item.action, /Continue/);
  assert.equal(item.paths.length, 1);
  assert.match(item.paths[0].result, /Enter a name first/);
  assert.doesNotMatch(JSON.stringify(item), /InternalDebug|validate|entry|QMessageBox/);
  assert.deepEqual(analyze(source.replace('send->setText(tr("Continue"))', 'auto send = new QPushButton("Continue", this)')), [item]);
  assert.deepEqual(analyze(source.replace('send->setText(tr("Continue"))', 'send->setText(dynamicText)')), []);
});

test("reject ungrounded, changed, unsafe or misleading evidence", () => {
  for (const source of [
    `/* ${panel} */`, `auto example = R"fixture(${panel})fixture";`,
    panel.replace("&Panel::checkTitle", "&Other::checkTitle"),
    panel.replaceAll("connect(editor,", "connect(other,"),
    panel.replaceAll("connect(editor,", "if (false) connect(editor,"),
    `#if 0\n${panel}\n#endif\n`,
    panel.replace("17 ?", "10 ?"),
    panel.replace("value.toStdString", "other.toStdString"),
    panel.replace("value.toStdString", "filter(value).toStdString"),
    panel.replace("if (value", "return; if (value"),
    panel.replace("Use at most 17 characters.", "token: confidential"),
    panel.replace("Use at most 17 characters.", "/home/user/internal.cpp"),
    panel.replace("Use at most 17 characters.", "ipcRenderer.invoke()"),
    panel.replace("if (value", "if (canChange()) if (value"),
  ]) assert.deepEqual(analyze(source), []);
  assert.deepEqual(desktopExperiences(new Map([["example.js", panel]])), []);
});
