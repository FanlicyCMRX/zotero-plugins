import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  applyMathTemplate, buildMathNoteHtml, MATH_STRUCTURE_CATEGORIES, MATH_SYMBOL_GROUPS,
} from "../src/ui/mathCatalog";
import { EditorBridge } from "../src/notes/editorBridge";
import { trashNoteByKey } from "../src/pane/windowController";

test("Word symbol groups and structure categories are complete", () => {
  assert.deepEqual(MATH_SYMBOL_GROUPS.map(group => group.id), ["basic", "greek", "arrows"]);
  assert.deepEqual(MATH_SYMBOL_GROUPS.map(group => group.items.map(i => i.glyph).join("")), [
    "±∞=≠~×÷!∝<≪>≫≤≥∓≅≈≡∀∃∄∂∇√∪∩∅∈∉⊂⊆°℃Δ·∘⊗⊕′",
    "αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ",
    "→←↔⇒⇐⇔↑↓↦⟹⟺¬∧∨∴∵⊥∥∠⟨⟩",
  ]);
  for (const group of MATH_SYMBOL_GROUPS) {
    assert.ok(group.label.trim());
    for (const item of group.items) assert.ok(item.label.trim() && item.latex.trim());
  }
  assert.deepEqual(MATH_STRUCTURE_CATEGORIES.map(c => c.id), [
    "fraction", "script", "radical", "integral", "largeop",
    "bracket", "func", "accent", "limit", "matrix",
  ]);
  assert.deepEqual(MATH_STRUCTURE_CATEGORIES.map(c => c.items.length), [5,5,3,4,4,6,9,10,4,5]);
  for (const category of MATH_STRUCTURE_CATEGORIES) {
    assert.ok(category.label.trim() && category.badge.trim());
    for (const item of category.items) {
      assert.ok(item.preview.trim() && item.label.trim() && item.template.includes("$1"));
      if (item.template.startsWith("\\begin")) assert.equal(item.preferDisplay, true);
    }
  }
});

test("template expansion preserves surrounding text and positions both caret offsets", () => {
  const frac = "\\frac{$1}{$2}";
  const check = (a: number, b: number, template: string, value: string, pos: number) =>
    assert.deepEqual(applyMathTemplate("abc", a, b, template),
      { value, selectionStart: pos, selectionEnd: pos });
  check(1, 2, "\\alpha ", "a\\alpha c", 8);
  check(1, 1, frac, "a\\frac{}{}bc", 7);
  check(1, 3, frac, "a\\frac{bc}{}", 11);
  check(3, 1, "\\sqrt{$1}", "a\\sqrt{bc}", 10);
  check(99, -1, "\\sqrt[$2]{$1}", "\\sqrt[]{abc}", 6);
  check(NaN, Infinity, "+", "+", 1);
  assert.equal(applyMathTemplate("$2", 0, 2, frac).value, "\\frac{$2}{}");
});

test("math HTML normalizes delimiters and escapes only HTML text metacharacters", () => {
  assert.equal(buildMathNoteHtml(" x ", false), '<span class="math">$x$</span>');
  assert.equal(buildMathNoteHtml(" $x$ ", true), '<pre class="math">$$x$$</pre>');
  assert.equal(buildMathNoteHtml("$$ x $$", false), '<span class="math">$x$</span>');
  assert.equal(buildMathNoteHtml('\\alpha < "&" >', true),
    '<pre class="math">$$\\alpha &lt; "&amp;" &gt;$$</pre>');
  for (const empty of ["  ", "$ $", "$$ $$"]) assert.equal(buildMathNoteHtml(empty, true), "");
});

const key = "1:NOTE";
function fixture() {
  let body = '<div data-schema-version="9"><p>old</p></div>';
  const item = {
    id: 7, libraryID: 1, key: "NOTE", isNote: () => true, isEditable: () => true,
    getNoteTitle: () => "测试", getNote: () => body, setNote: (v: string) => { body = v; },
    saveTx: async () => {},
  };
  const initial = { pinMode: true, pinnedNoteStableKey: key,
    perPaperBindings: { a: key, b: key, c: "1:OTHER" } };
  let prefs = JSON.stringify(initial);
  const calls: string[] = [];
  const env = globalThis as any;
  const z = env.Zotero = {
    Prefs: { get: () => prefs, set: (_: string, value: string) => { prefs = value; } },
    Items: {
      getByLibraryAndKey: () => item,
      trashTx: async (id: number) => { calls.push("trash " + id); },
    },
  };
  const actions = {
    warn: (msg: string) => calls.push(msg), isClosed: () => false,
    beforeTrash: () => calls.push("unmount"),
  };
  return { item, z, initial, bindings: () => JSON.parse(prefs), calls, actions };
}

const env = globalThis as any;
const original = { Zotero: env.Zotero, Services: env.Services };
afterEach(() => Object.assign(env, original));

test("mounted editor accepts repeated formulas while blocking concurrent writes", async () => {
  const { item } = fixture();
  const messages: unknown[] = [];
  let focused = 0;
  const instance = {
    _item: item, _initPromise: Promise.resolve(), focus: () => focused++,
    _postMessage: (message: unknown) => messages.push(message),
  };
  const bridge = new EditorBridge();
  await bridge.mountNote({
    doc: { createXULElement: () => ({
      setAttribute() {}, getCurrentInstance: () => instance, remove() {},
    }) } as any,
    hostEl: { appendChild() {} } as any, noteItem: item, tabID: "tab",
  });
  const first = bridge.insertMathFormula("x", false);
  assert.equal((await bridge.insertMathFormula("x", false)).ok, false);
  const expectedInline = { ok: true, method: "editor-postmessage", noteStableKey: key, message: "已插入行内公式" };
  const expectedDisplay = { ok: true, method: "editor-postmessage", noteStableKey: key, message: "已插入块级公式" };
  assert.deepEqual(await first, expectedInline);
  assert.deepEqual(await bridge.insertMathFormula("x", false), expectedInline);
  assert.deepEqual(await bridge.insertMathFormula("y", true), expectedDisplay);
  const inlinePost = { action: "insertHTML", html: '<p><span class="math">$x$</span></p>' };
  const displayPost = { action: "insertHTML", html: '<p></p><pre class="math">$$y$$</pre><p></p>' };
  assert.deepEqual(messages, [inlinePost, inlinePost, displayPost]);
  assert.equal(focused, 3);
  bridge.unmount();
});

test("fallback respects editability, schema, escaping and save rollback", async () => {
  const { item } = fixture();
  const bridge = new EditorBridge();
  const insert = () => bridge.insertMathFormula("a&b", true, key);
  const old = item.getNote();
  assert.equal((await bridge.insertMathFormula(" ", false)).message, "请输入公式内容");
  item.isEditable = () => false;
  assert.equal((await insert()).ok, false);
  assert.equal(item.getNote(), old);
  item.isEditable = () => true;
  item.saveTx = async () => { throw Error("save"); };
  assert.equal((await insert()).ok, false);
  assert.equal(item.getNote(), old);
  item.saveTx = async () => {};
  assert.deepEqual(await insert(), {
    ok: true, method: "item-fallback", noteStableKey: key, message: "已插入块级公式",
  });
  assert.equal(item.getNote(), '<div data-schema-version="9"><p>old</p><pre class="math">$$a&amp;b$$</pre></div>');
  item.setNote(old.slice(0, -6));
  assert.equal((await insert()).ok, false);
});

test("trash requires edit permission and explicit confirmation", async () => {
  const { item, calls, actions, initial, bindings } = fixture();
  for (const confirm of [undefined, () => false, () => 1]) {
    env.Services = { prompt: { confirm } };
    assert.equal(await trashNoteByKey({}, key, actions), "cancelled");
  }
  item.isEditable = () => false;
  env.Services = { prompt: { confirm: () => true } };
  assert.equal(await trashNoteByKey({}, key, actions), "cancelled");
  assert.deepEqual(calls, ["当前文库为只读，无法删除笔记"]);
  assert.deepEqual(bindings(), initial);
});

test("confirmed trash clears only matching bindings and restores them on failure", async () => {
  const { z, calls, actions, initial, bindings } = fixture();
  env.Services = { prompt: { confirm: () => true } };
  const trash = z.Items.trashTx;
  z.Items.trashTx = async () => { throw Error("trash failed"); };
  await assert.rejects(trashNoteByKey({}, key, actions), /trash failed/);
  assert.deepEqual(bindings(), initial);
  z.Items.trashTx = trash;
  assert.equal(await trashNoteByKey({}, key, actions), "trashed");
  assert.deepEqual(calls, ["unmount", "unmount", "trash 7"]);
  assert.deepEqual(bindings(), {
    pinMode: false, pinnedNoteStableKey: null, perPaperBindings: { c: "1:OTHER" },
  });
});
