import test from "node:test";
import assert from "node:assert/strict";
import { CleanupManager } from "../src/lifecycle/cleanupManager";
import { EditorBridge } from "../src/notes/editorBridge";
import { buildNoteAnchorFromDom, buildNoteLinkHref, createLinkGroupId, findAnchorRangeInDom,
  normalizeNoteText, parseNoteLinkHref, resolveNoteStableKeyFromLink } from "../src/notes/noteLink";
import { applyNoteLinkToEditor, attachNoteLinkClickInterceptor, captureEditorSelectionSnapshot, suppressNativeNoteLinkPopup,
  createStagedHighlightController, removeNoteLinkFromEditor, revealAnchorInEditor } from "../src/notes/editorLinkAdapter";
import { createNoteLinkCoordinator } from "../src/pane/noteLinkCoordinator";
import type { NoteAnchor, NoteSelectionSnapshot, PaneId } from "../src/types";

const anchor: NoteAnchor = { v: 1, q: "量子 ∫𝛼² 🚀", n: 8, p: 0, id: "Group123" };
const href = buildNoteLinkHref({ key: "ABC" }, anchor);
const link = (key: string) => parseNoteLinkHref(buildNoteLinkHref({ key }, anchor))!;
const env = globalThis as any;
const previous = env.Zotero;
test.afterEach(() => { env.Zotero = previous; });

test("native popup suppression follows ZSN href, title, text, selection and recent clicks", () => {
  const attrs = new Map<string, string>();
  let match = "";
  const popup = {
    textContent: "",
    querySelector: (selector: string) => match && selector.split(", ").includes(match) ? {} : null,
    setAttribute: (key: string, value: string) => attrs.set(key, value),
    removeAttribute: (key: string) => attrs.delete(key),
  };
  const doc: any = { querySelectorAll: (selector: string) =>
    selector === ".popup-container .popup, .link-popup" ? [popup] : [] };
  const win: any = {};
  const check = (hidden: boolean, recent = false) => {
    suppressNativeNoteLinkPopup(doc, win, recent);
    assert.equal(attrs.get("data-zsn-hidden"), hidden ? "true" : undefined);
  };
  for (match of ['a[href*="#zsn-note="]', '[title*="#zsn-note="]']) {
    attrs.clear();
    check(true);
  }
  match = "";
  popup.textContent = href;
  check(true);
  popup.textContent = href.split("#")[0];
  check(false);
  check(true, true);
  const caret = { nodeType: 3, parentElement: {
    closest: (selector: string) => selector === '.ProseMirror a[href*="#zsn-note="]',
  } };
  for (const selection of [{ anchorNode: caret }, { focusNode: caret },
    { rangeCount: 1, getRangeAt: () => ({ startContainer: caret }) }]) {
    attrs.clear();
    win.getSelection = () => selection;
    check(true);
  }
  popup.textContent = "https://example.com";
  check(false, true);
});

test("personal and group addresses round-trip Unicode and resolve actual library IDs", async () => {
  assert.match(createLinkGroupId(), /^[a-zA-Z0-9]{8}$/);
  assert.match(href, /^zotero:\/\/select\/library\/items\/ABC#zsn-note=[\w-]+$/);
  assert.deepEqual(parseNoteLinkHref(href)?.anchor, anchor);
  env.Zotero = {
    Libraries: { userLibraryID: 3, get: () => ({ libraryType: "group", groupID: 888 }) },
    Groups: { getLibraryIDFromGroupID: (id: number) => id === 888 ? 7 : null },
    Items: { getByLibraryAndKeyAsync: async () => ({ isNote: () => true }) },
  };
  const group = buildNoteLinkHref({ libraryID: 7, key: "ABC" }, anchor);
  assert.equal(group, buildNoteLinkHref({ groupID: 888, itemKey: "ABC" }, anchor));
  assert.equal(await resolveNoteStableKeyFromLink(parseNoteLinkHref(group)!), "7:ABC");
  assert.equal(await resolveNoteStableKeyFromLink(parseNoteLinkHref(href)!), "3:ABC");
  for (const item of [null, { deleted: true }, { trashed: true }, { isNote: () => false }]) {
    env.Zotero.Items = { getByLibraryAndKey: () => item };
    assert.equal(await resolveNoteStableKeyFromLink(link("A")), null);
  }
});

test("bounded excerpts and strict payload validation", () => {
  const long = "🚀".repeat(500);
  const url = buildNoteLinkHref({ itemKey: "a" }, { v: 1, q: long, pre: long, suf: long });
  const a = parseNoteLinkHref(url)!.anchor;
  assert.equal(a.q, "🚀".repeat(60));
  assert.equal(a.pre, "🚀".repeat(24));
  assert.equal(a.suf, a.pre);
  assert.ok(url.length < 1200);
  const prefix = href.split("=")[0] + "=";
  for (const bad of [null, undefined, "", "https://example.org", href + "=", href + "?x", prefix,
    href.replace("library", "groups/x"), href.replace("ABC", "A-B"), prefix + "_", prefix + "a".repeat(2000),
    ...[{}, { v: 2, q: "a" }, { v: 1, q: " " }, { v: 1, q: 1 }, { ...anchor, p: -1 }]
      .map(o => prefix + Buffer.from(JSON.stringify(o)).toString("base64url"))])
    assert.equal(parseNoteLinkHref(bad), null);
});

function frame(...chunks: string[]) {
  const layers: any[] = [];
  const win: any = new EventTarget();
  const root: any = { nodeType: 1, contains: () => true };
  const nodes = chunks.map(data => ({
    data, nodeValue: data, nodeType: 3, length: data.length, isConnected: true,
    parentElement: { closest: (selector: string) => data.startsWith(".") && selector.includes(data) },
  }));
  function range(start = 0, end = nodes[0].length): any {
    return {
      startContainer: nodes[0], endContainer: nodes[0], startOffset: start, endOffset: end,
      commonAncestorContainer: root, intersectsNode: () => true,
      cloneRange() { return { ...this }; },
      toString() { return this.startContainer.data.slice(this.startOffset, this.endOffset); },
      setStart(node: Text, offset: number) { this.startContainer = node; this.startOffset = offset; },
      setEnd(node: Text, offset: number) { this.endContainer = node; this.endOffset = offset; },
      getClientRects: () => [{ left: 2, top: 4, width: 30, height: 10 }],
    };
  }
  const doc: any = {
    body: { appendChild: (el: any) => layers.push(el) },
    createElement: () => ({ style: {}, appendChild() {}, remove() { layers.splice(layers.indexOf(this), 1); } }),
    querySelector: () => root, createRange: range,
    createTreeWalker() { let i = 0; return { nextNode: () => nodes[i++] ?? null }; },
  };
  root.ownerDocument = doc;
  win.getSelection = () => ({ rangeCount: 1, getRangeAt: () => range() });
  return { iframeDoc: doc, iframeWin: win, root, nodes, range, layers, inst: { _iframeWindow: win } };
}

test("normalized selection maps UTF-16 offsets across skipped math nodes", () => {
  assert.equal(normalizeNoteText("  a\u00a0\r\n b\u200b "), "a b");
  const f = frame("🚀前 文", ".math-src", ".katex-html", "字\u00a0\n 终");
  const r = f.range(3);
  r.setEnd(f.nodes[3], f.nodes[3].length);
  const a = buildNoteAnchorFromDom(f.root, r)!;
  assert.equal(a.q, "文字 终");
  assert.equal(a.p, 3);
  const found = findAnchorRangeInDom(f.iframeDoc, f.root, a)!;
  assert.equal(found.startOffset, 4);
  assert.equal(found.endContainer, f.nodes[3]);
  assert.equal(found.endOffset, f.nodes[3].length);
  assert.equal(findAnchorRangeInDom(f.iframeDoc, f.root, anchor), null);
});

test("duplicate quotes use context before proximity, with edited excerpt recovery", () => {
  const f = frame("A quote x B quote y");
  const find = (a: NoteAnchor) => findAnchorRangeInDom(f.iframeDoc, f.root, a)?.startOffset;
  assert.equal(find({ v: 1, q: "quote", p: 2, pre: "B ", suf: " y" }), 12);
  assert.equal(find({ v: 1, q: "quote", p: 13 }), 12);
  const g = frame("before abcdefghijklmnopqrstuvwxyz new");
  assert.equal(findAnchorRangeInDom(g.iframeDoc, g.root,
    { v: 1, q: "abcdefghijklmnopqrstuvwxyz old", pre: "before " })?.startOffset, 7);
});

test("snapshot and atomic mark transactions skip protected leaves and unlink only matching marks", async () => {
  const f = frame("abcdefgh");
  const calls: any[] = [];
  const tr = { addMark: (...args: any[]) => calls.push(args), removeMark: (...args: any[]) => calls.push(args) };
  const bold = { type: { name: "strong" } };
  const matching = { type: { name: "link" }, attrs: { href: link("XYZ").href } };
  const other = { type: { name: "link" }, attrs: { href: "https://example.org" } };
  const doc = {
    content: { size: 10 }, textBetween: () => "abcdefgh",
    nodesBetween(_a: number, _b: number, fn: Function) {
      ["strong", "link", "annotation", "citation", "math_inline", "code", "code_block", "em"].forEach((name, i) =>
        fn({ type: { name }, marks: [{ type: { name } }], isText: true, nodeSize: 1 }, i + 1,
          { type: { allowsMarkType: () => true } }));
    },
    descendants(fn: Function) { fn({ isText: true, marks: [bold, matching, other], nodeSize: 8 }, 1); },
  };
  const view = { state: { selection: { from: 1, to: 9 }, doc, tr, schema: { marks: { link: { create: (x: any) => x } } } },
    dispatch: (transaction: any) => calls.push(transaction) };
  f.iframeWin.wrappedJSObject = { _currentEditorInstance: { _editorCore: { view } } };
  const snapshot = captureEditorSelectionSnapshot({ ...f, pane: "A", generation: 1, noteKey: "1:A", viewportRect: {} as DOMRect })!;
  assert.equal(snapshot.from, 1);
  assert.ok((await applyNoteLinkToEditor({ ...f, snapshot, href })).ok);
  assert.deepEqual(calls.splice(0), [[1, 2, { href }], [8, 9, { href }], tr]);
  assert.ok((await removeNoteLinkFromEditor({ ...f, href })).ok);
  assert.deepEqual(calls, [[1, 9, matching], tr]);
  assert.equal(f.nodes[0].data, "abcdefgh");
});

test("flash and staged layers live in body and clear on replacement, abort and scroll", async () => {
  const f = frame(anchor.q);
  const controller = new AbortController();
  assert.ok(await revealAnchorInEditor({ ...f, anchor }));
  assert.ok(await revealAnchorInEditor({ ...f, anchor, signal: controller.signal }));
  assert.equal(f.layers.length, 1);
  assert.equal(f.layers[0].className, "zsn-anchor-flash-layer");
  controller.abort();
  assert.equal(f.layers.length, 0);
  const scope = new CleanupManager();
  createStagedHighlightController(f.iframeWin, f.iframeDoc, scope)({ anchor } as NoteSelectionSnapshot);
  assert.equal(f.layers.length, 1);
  f.iframeWin.dispatchEvent(new Event("scroll"));
  assert.equal(f.layers.length, 0);
  scope.runAll();
});

test("capture clicks translate coordinates, support Ctrl/Cmd and suppress drags", () => {
  const scope = new CleanupManager();
  const f = frame("test");
  const events: any[] = [];
  const el = { getAttribute: () => href, getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }) };
  f.iframeWin.closest = () => el;
  attachNoteLinkClickInterceptor({ ...f, scope, getFrameRect: () => ({ left: 10, top: 20 } as DOMRect),
    onClickNoteLink: e => events.push(e) });
  const send = (type: string, x: number, flags = {}) => f.iframeWin.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), { clientX: x, clientY: 0, ...flags }));
  for (const flags of [{}, { ctrlKey: true }, { metaKey: true }]) {
    send("mousedown", 0, flags);
    assert.equal(send("click", 3, flags), false);
  }
  send("mousedown", 0);
  send("mousemove", 8);
  send("click", 0);
  scope.runAll();
  send("click", 0);
  assert.deepEqual(events.map(e => e.directJump), [false, true, true]);
  assert.equal(events[0].viewportRect.top, 22);
});

function setup() {
  const keys = { A: "1:A", B: "1:B" };
  const calls: string[] = [], urls: string[] = [];
  const writes: NoteSelectionSnapshot[] = [];
  const generation = (pane: PaneId) => config.generation + (pane === "B" ? 1 : 0);
  const config = { dual: true, fail: false, found: true, generation: 1 };
  env.Zotero = { Items: { getByLibraryAndKey: (_: number, key: string) => key === "MISS" ? null : {} } };
  const bridge = (pane: PaneId): any => ({
    getGeneration: () => generation(pane),
    setStagedHighlight: (s: any) => { if (s) calls.push("stage" + pane); },
    applyNoteLink: async (snapshot: NoteSelectionSnapshot, url: string) => {
      writes.push(snapshot);
      urls.push(url);
      calls.push("write" + pane);
      return { ok: !(config.fail && writes.length === 2) };
    },
    saveSync: () => calls.push("save" + pane),
    unlinkNoteLink: async (href: string) => {
      calls.push("unlink" + pane);
      return { ok: href === urls[0] };
    },
    whenReady: async () => true,
    revealAnchor: async () => { calls.push("show" + pane); return config.found; },
  });
  const bridges = { A: bridge("A"), B: bridge("B") };
  const c = createNoteLinkCoordinator({
    getBridge: p => bridges[p], getPaneNoteKey: p => keys[p], getPaneNoteItem: p => ({ key: keys[p].slice(2) }),
    getSplitMode: () => config.dual ? "dual" : "single",
    openNoteInPane: async (p, key) => { calls.push("open" + p); keys[p] = key; config.dual = true; return true; },
    showToast: m => calls.push(m),
  });
  const select = (pane: PaneId, overrides: Partial<NoteSelectionSnapshot> = {}) =>
    c.updateSelection(pane, {
      pane, noteKey: keys[pane], generation: generation(pane), anchor, ...overrides,
    } as NoteSelectionSnapshot);
  return { keys, calls, urls, writes, config, c, select };
}

test("blur retains staged selection and both directions share an ID", async () => {
  const { c, calls, urls, select } = setup();
  select("A");
  c.updateSelection("A", null);
  select("B");
  assert.ok(c.hasDualSelection());
  assert.ok(calls.includes("stageA"));
  assert.ok(await c.connect("both"));
  const [ab, ba] = urls.map(url => parseNoteLinkHref(url)!);
  assert.deepEqual([ab.itemKey, ba.itemKey], ["B", "A"]);
  assert.ok(ab.anchor.id && ab.anchor.id === ba.anchor.id);
  assert.equal(c.hasDualSelection(), false);
});

test("stale selections are rejected and partial cross-note links roll back", async () => {
  const { c, config, select, calls } = setup();
  select("A"); select("B");
  config.fail = true;
  assert.equal(await c.connect("both"), false);
  assert.ok(calls.includes("unlinkA"));
  config.generation++;
  assert.equal(await c.connect("AtoB"), false);
  assert.equal(c.hasDualSelection(), false);
});

const otherAnchor = { ...anchor, q: "next", n: 4, p: 8 };

test("same-note overlap by editor offsets, anchor positions or identical context is rejected", async () => {
  const { c, keys, select, calls, writes } = setup();
  keys.B = keys.A;
  select("A", { from: 1, to: 9 });
  for (const selection of [
    { from: 8, to: 12, anchor: otherAnchor },
    { anchor: { ...otherAnchor, p: 7 } },
    { anchor: { ...anchor, p: 30 } },
  ]) {
    select("B", selection);
    assert.equal(c.hasDualSelection(), false);
    assert.equal(await c.connect("both"), false);
    assert.equal(calls.at(-1), "不能将同一段文字链接到自身");
  }
  assert.equal(writes.length, 0);
});

function sameNoteSetup() {
  const f = setup();
  f.keys.B = f.keys.A;
  f.select("A", { from: 1, to: 9 });
  f.select("B", { from: 9, to: 13, range: {} as Range, anchor: otherAnchor });
  f.calls.length = 0;
  return f;
}

test("adjacent same-note selections share one writer and save after both marks", async () => {
  const { c, calls, writes, urls } = sameNoteSetup();
  assert.ok(c.hasDualSelection());
  const first = c.getSnapshot("A");
  assert.ok(await c.connect("both"));
  assert.deepEqual(calls.slice(0, 3), ["writeA", "writeA", "saveA"]);
  assert.equal(writes[0], first);
  const { pane, generation, from, to, range } = writes[1];
  assert.deepEqual([pane, generation, from, to, range], ["A", 1, null, null, undefined]);
  assert.equal(writes[1].anchor, otherAnchor);
  assert.deepEqual(urls.map(url => parseNoteLinkHref(url)!.anchor.q), [otherAnchor.q, anchor.q]);
});

test("same-note reverse direction saves through B", async () => {
  const { c, calls } = sameNoteSetup();
  assert.ok(await c.connect("BtoA"));
  assert.deepEqual(calls.slice(0, 2), ["writeB", "saveB"]);
});

test("failed second same-note mark rolls back the first href on the writer", async () => {
  const { c, config, calls } = sameNoteSetup();
  config.fail = true;
  assert.equal(await c.connect("both"), false);
  assert.deepEqual(calls, ["writeA", "writeA", "unlinkA", "双向链接失败，已撤销第一处链接"]);
});

test("same-note jump stays in the source unless the opposite pane also shows the note", async () => {
  const { c, calls, config, keys } = setup();
  config.dual = false;
  assert.ok(await c.navigateFromLink("A", link("A")));
  keys.B = keys.A;
  assert.ok(await c.navigateFromLink("A", link("A")));
  config.dual = true;
  assert.ok(await c.navigateFromLink("A", link("A")));
  assert.ok(await c.navigateFromLink("B", link("A")));
  assert.deepEqual(calls, ["showA", "showA", "showB", "showA"]);
});

test("jump opens opposite pane, reuses either side, handles self, missing and edited notes", async () => {
  const { c, calls, config } = setup();
  config.dual = false;
  for (const [p, key] of [["A", "C"], ["A", "C"], ["B", "A"], ["B", "C"]] as const)
    assert.ok(await c.navigateFromLink(p, link(key)));
  assert.deepEqual(calls, ["openB", "showB", "showB", "showA", "showB"]);
  assert.equal(await c.navigateFromLink("A", link("MISS")), false);
  assert.equal(calls.at(-1), "目标笔记不存在或已被移入回收站");
  config.found = false;
  assert.ok(await c.navigateFromLink("A", link("C")));
  assert.equal(calls.at(-1), "已打开目标笔记（原选段可能已修改）");
});

test("a newer jump supersedes pending resolution", async () => {
  const { c, calls } = setup();
  const first = c.navigateFromLink("A", link("C"));
  await c.navigateFromLink("B", link("A"));
  assert.equal(await first, false);
  assert.deepEqual(calls, ["showA"]);
  c.destroy();
});

test("HTML fallback posts escaped text in reverse order and skips protected segments", async () => {
  const f = frame("<a>", ".citation", "a&b");
  const range = f.range();
  range.setEnd(f.nodes[2], 3);
  f.iframeWin.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  const messages: string[] = [];
  const inst = { _postMessage: ({ html }: any) => messages.push(html) };
  const snapshot = { anchor, range, rawText: range.toString() } as NoteSelectionSnapshot;
  assert.ok((await applyNoteLinkToEditor({ ...f, inst, snapshot, href })).ok);
  assert.equal(messages.length, 2);
  assert.match(messages[0], />a&amp;b<\/a><\/p>$/);
  assert.match(messages[1], />&lt;a&gt;<\/a><\/p>$/);
});

test("bridge readiness follows fresh mount, reuse, cancellation and unmount", async () => {
  const bridge = new EditorBridge();
  const hostEl: any = { appendChild(el: any) { el.parentElement = this; } };
  const iframeDoc = Object.assign(new EventTarget(), {
    head: { appendChild() {} }, createElement: () => ({ setAttribute() {}, remove() {} }),
  });
  const win = Object.assign(new EventTarget(), { document: iframeDoc });
  let inst: any, ready!: () => void;
  const editor = {
    set item(item: any) {
      inst = { _item: item, _iframeWindow: win, _initPromise: new Promise<void>(resolve => { ready = resolve; }) };
    },
    getCurrentInstance: () => inst, setAttribute() {}, remove() {},
  };
  const doc: any = { createXULElement: () => editor };
  const mount = (id: number) => bridge.mountNote({ doc, hostEl, tabID: "t",
    noteItem: { id, libraryID: 1, key: "N" + id, isEditable: () => true } });
  await mount(1);
  const first = bridge.whenReady("1:N1");
  ready();
  assert.ok(await first);
  const generation = bridge.getGeneration();
  await mount(2);
  assert.ok(bridge.getGeneration() > generation);
  assert.equal(await bridge.whenReady("1:N1"), false);
  const controller = new AbortController();
  const cancelled = bridge.whenReady("1:N2", controller.signal);
  controller.abort();
  assert.equal(await cancelled, false);
  const second = bridge.whenReady("1:N2");
  ready();
  assert.ok(await second);
  await mount(3);
  const third = bridge.whenReady("1:N3");
  bridge.unmount();
  ready();
  assert.equal(await third, false);
});
