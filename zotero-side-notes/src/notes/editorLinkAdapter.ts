import type { InsertResult, NoteAnchor, NoteLinkClickEvent, NoteSelectionSnapshot, PaneId,
  SelectionViewportRect, StableItemKey } from "../types";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { linkableNoteSegments } from "../capture/noteToAiBridge";
import { buildNoteAnchorFromDom, findAnchorRangeInDom, normalizeNoteText, parseNoteLinkHref } from "./noteLink";

const env = globalThis as any;
const utils = () => env.Components?.utils ?? env.Cu;
function getPmView(inst: any) {
  try { return inst?._iframeWindow?.wrappedJSObject?._currentEditorInstance?._editorCore?.view; }
  catch { return null; }
}
function cloneForPm<T>(obj: T, win: Window): T {
  return utils()?.cloneInto ? utils().cloneInto(obj, win) : obj;
}
function visit(win: Window, fn: (...args: any[]) => unknown) {
  const cu = utils();
  if (!cu?.exportFunction) return fn;
  const unwrap = (obj: any) => obj && cu.waiveXrays ? cu.waiveXrays(obj) : obj;
  return cu.exportFunction((node: any, pos: number, parent: any) =>
    fn(unwrap(node), pos, unwrap(parent)), win);
}
type Frame = { iframeWin: Window; iframeDoc: Document };
type Editor = Frame & { inst: any; isCurrent?: () => boolean };
const fail = (message: string): InsertResult => ({ ok: false, method: "failed", message });
const done = (): InsertResult => ({ ok: true, method: "editor-postmessage", message: "" });

const noteLinkSelector = '.ProseMirror a[href*="#zsn-note="]';

function selectionInNoteLink(win: Window): boolean {
  try {
    const sel = win.getSelection?.();
    if (!sel) return false;
    const inside = (node: Node | null) =>
      !!(node?.nodeType === 1 ? node as Element : node?.parentElement)?.closest?.(noteLinkSelector);
    return inside(sel.anchorNode) || inside(sel.focusNode) ||
      (sel.rangeCount > 0 && inside(sel.getRangeAt(0).startContainer));
  } catch { return false; }
}

export function suppressNativeNoteLinkPopup(
  iframeDoc: Document, iframeWin: Window, recentlyClickedZsnLink = false
): void {
  try {
    for (const popup of Array.from(iframeDoc.querySelectorAll(".popup-container .popup, .link-popup"))) {
      const text = popup.textContent || "";
      if (popup.querySelector?.('a[href*="#zsn-note="], [title*="#zsn-note="]') ||
          (text.includes("zotero://select/") &&
            (text.includes("#zsn-note=") || recentlyClickedZsnLink || selectionInNoteLink(iframeWin)))) {
        popup.setAttribute("data-zsn-hidden", "true");
      } else {
        popup.removeAttribute?.("data-zsn-hidden");
      }
    }
  } catch { /* The iframe may have been detached. */ }
}

export function attachNoteLinkClickInterceptor(opts: Frame & {
  hostWin?: Window | null;
  scope: CleanupManager; getFrameRect: () => DOMRect | null;
  onClickNoteLink: (ev: NoteLinkClickEvent) => void; onFocusPane?: () => void;
}) {
  const { scope, iframeWin, iframeDoc } = opts;
  let lastZsnClickAt = 0;
  const syncPopup = () => suppressNativeNoteLinkPopup(iframeDoc, iframeWin, Date.now() - lastZsnClickAt < 800);
  for (const type of ["mouseup", "selectionchange", "keyup"]) {
    scope.addListener(iframeWin, type, syncPopup, true);
  }
  try {
    const Observer = (opts.hostWin as (Window & typeof globalThis) | null)?.MutationObserver || env.MutationObserver;
    const target = iframeDoc.querySelector(".popup-container") || iframeDoc.body || iframeDoc.documentElement;
    if (Observer && target) {
      const observer = new Observer(syncPopup);
      observer.observe(target, { childList: true, subtree: true });
      scope.addObserver(observer);
    }
  } catch { /* Gecko can deny cross-compartment observation. */ }
  syncPopup();
  let press: { el: Element; x: number; y: number; dragged: boolean } | undefined;
  const moved = (e: MouseEvent) => press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5;
  scope.addListener(iframeWin, "focusin", () => opts.onFocusPane?.(), true);
  scope.addListener(iframeWin, "mousemove", event => {
    if (press && moved(event as MouseEvent)) press.dragged = true;
  }, true);
  function intercept(event: Event) {
    const e = event as MouseEvent;
    const down = e.type === "mousedown";
    if (down) { press = undefined; opts.onFocusPane?.(); }
    const target = e.target as Element | null;
    const el = (target?.nodeType === 3 ? target.parentElement : target)?.closest?.(noteLinkSelector);
    const parsed = parseNoteLinkHref(el?.getAttribute("href"));
    if (down || e.type === "click") {
      if (parsed && e.button !== 2) lastZsnClickAt = Date.now();
      syncPopup();
    }
    if (!el || !parsed || e.button === 2) return;
    if (down) {
      press = { el, x: e.clientX, y: e.clientY, dragged: e.shiftKey };
      if (!e.shiftKey) e.stopPropagation(); // keep native drag selection
      return;
    }
    const skip = e.shiftKey || press?.dragged || moved(e) || (press && press.el !== el);
    press = undefined;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (skip) return;
    const frame = opts.getFrameRect(), r = el.getBoundingClientRect();
    const left = r.left + (frame?.left ?? 0), top = r.top + (frame?.top ?? 0);
    opts.onClickNoteLink({ parsed, linkEl: el, directJump: Boolean(e.ctrlKey || e.metaKey),
      viewportRect: { left, top, right: left + r.width, bottom: top + r.height, width: r.width, height: r.height } });
  }
  for (const type of ["mousedown", "click", "auxclick"]) scope.addListener(iframeWin, type, intercept, true);
}

export function captureEditorSelectionSnapshot(opts: Editor & {
  pane: PaneId; noteKey: StableItemKey; generation: number; viewportRect: SelectionViewportRect;
  fallbackText?: string; fallbackRawText?: string;
}): NoteSelectionSnapshot | null {
  try {
    const { pane, noteKey, generation, viewportRect } = opts;
    const sel = opts.iframeWin.getSelection();
    const root = opts.iframeDoc.querySelector(".ProseMirror");
    if (!root || !sel?.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0).cloneRange();
    const anchor = buildNoteAnchorFromDom(root, range);
    if (!anchor) return null;
    const pm = getPmView(opts.inst)?.state?.selection;
    const rawText = range.toString() || opts.fallbackRawText || "";
    return { pane, noteKey, generation, viewportRect, range, anchor, rawText, timestamp: Date.now(),
      text: opts.fallbackText || normalizeNoteText(rawText), from: pm?.from ?? null, to: pm?.to ?? null };
  } catch { return null; }
}

const protectedTypes = new Set(["link", "annotation", "citation", "math_inline", "math_display",
  "code", "code_block", "image", "highlight", "underline_annotation"]);

function locate(doc: Document, snapshot: NoteSelectionSnapshot) {
  const root = doc.querySelector(".ProseMirror");
  if (!root) return null;
  const range = snapshot.range;
  if (range && root.contains(range.commonAncestorContainer) && !range.collapsed &&
      normalizeNoteText(range.toString()) === normalizeNoteText(snapshot.rawText)) return range;
  return findAnchorRangeInDom(doc, root, snapshot.anchor);
}

async function insertSegments({ inst, iframeDoc: doc, iframeWin, snapshot, href, isCurrent }: Editor & {
  snapshot: NoteSelectionSnapshot; href: string;
}) {
  const range = locate(doc, snapshot);
  const sel = iframeWin.getSelection();
  const segments = range && linkableNoteSegments(range, doc);
  if (!sel || !segments?.length) return fail("当前选区无可链接的普通文字");
  for (const seg of segments.reverse()) {
    if (inst._destroyed || isCurrent?.() === false || seg.node.isConnected === false ||
        seg.node.nodeValue?.slice(seg.start, seg.end) !== seg.text)
      return fail("选段已变化，请重新选择");
    const sub = doc.createRange();
    sub.setStart(seg.node, seg.start);
    sub.setEnd(seg.node, seg.end);
    sel.removeAllRanges();
    sel.addRange(sub);
    if (doc.createEvent) {
      const event = doc.createEvent("Event");
      event.initEvent("selectionchange", false, false);
      doc.dispatchEvent(event);
    }
    const text = seg.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    inst._postMessage({ action: "insertHTML", html: '<p><a href="' + href + '">' + text + '</a></p>' });
    await new Promise(resolve => env.setTimeout(resolve, 65));
  }
  return done();
}

export async function applyNoteLinkToEditor(opts: Editor & {
  snapshot: NoteSelectionSnapshot; href: string;
}): Promise<InsertResult> {
  try {
    const { snapshot, href, iframeWin } = opts;
    if (!parseNoteLinkHref(href)) return fail("无效笔记链接");
    const view = getPmView(opts.inst);
    if (!view) return await insertSegments(opts);
    const { doc, schema, tr } = view.state;
    const type = schema.marks.link;
    if (!type || view.editable === false) return fail("笔记不可编辑");
    let { from, to } = snapshot;
    const expected = normalizeNoteText(snapshot.rawText);
    const matches = (a: number, b: number) => {
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > doc.content.size) return false;
      const t1 = normalizeNoteText(doc.textBetween(a, b, ""));
      const t2 = normalizeNoteText(doc.textBetween(a, b, " "));
      return t1 === expected || t2 === expected ||
        ((t1.startsWith(snapshot.anchor.q) || t2.startsWith(snapshot.anchor.q)) &&
          (Array.from(t1).length === snapshot.anchor.n || Array.from(t2).length === snapshot.anchor.n));
    };
    if (from == null || to == null || !matches(from, to)) {
      const range = locate(opts.iframeDoc, snapshot);
      if (!range) return fail("选段已变化，请重新选择");
      from = Number(view.posAtDOM(range.startContainer, range.startOffset));
      to = Number(view.posAtDOM(range.endContainer, range.endOffset));
      if (!matches(from, to)) return fail("选段已变化，请重新选择");
    }
    const mark = type.create(cloneForPm({ href }, iframeWin));
    const start = from, end = to;
    let applied = false;
    doc.nodesBetween(start, end, visit(iframeWin, (node, pos, parent) => {
      if (protectedTypes.has(node.type.name) || node.attrs?.annotation) return false;
      for (const m of node.marks ?? []) if (protectedTypes.has(m.type.name) || m.attrs?.annotation) return false;
      if (!node.isText || parent.type.allowsMarkType(type) === false) return;
      const a = Math.max(start, pos), b = Math.min(end, pos + node.nodeSize);
      if (b > a) { tr.addMark(a, b, mark); applied = true; }
    }));
    if (!applied) return fail("当前选区无可链接的普通文字");
    view.dispatch(tr);
    return done();
  } catch { return fail("建立笔记链接失败"); }
}

export async function removeNoteLinkFromEditor({ inst, iframeWin, href, linkEl }: Editor & {
  href: string; linkEl?: Element;
}): Promise<InsertResult> {
  try {
    const parsed = parseNoteLinkHref(href);
    if (!parsed) return fail("无效笔记链接");
    const view = getPmView(inst);
    if (!view) {
      if (!linkEl?.isConnected || linkEl.getAttribute("href") !== href) return fail("链接已失效");
      while (linkEl.firstChild) linkEl.parentNode!.insertBefore(linkEl.firstChild, linkEl);
      linkEl.remove();
      return done();
    }
    if (view.editable === false) return fail("笔记不可编辑");
    const { doc, tr } = view.state;
    const id = parsed.anchor.id;
    let removed = false;
    doc.descendants(visit(iframeWin, (node, pos) => {
      if (!node.isText) return;
      for (const mark of node.marks) {
        if (mark.type.name !== "link") continue;
        const url = mark.attrs.href;
        if (url === href || (id && parseNoteLinkHref(url)?.anchor.id === id)) {
          tr.removeMark(pos, pos + node.nodeSize, mark);
          removed = true;
        }
      }
    }));
    if (!removed) return fail("链接已失效");
    view.dispatch(tr);
    return done();
  } catch { return fail("断开笔记链接失败"); }
}

const flashes = new WeakMap<Document, () => void>();
function overlay(doc: Document, range: Range, staged: boolean) {
  const layer = doc.createElement("div");
  layer.className = staged ? "zsn-staged-highlight" : "zsn-anchor-flash-layer";
  layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:9999;transition:opacity 900ms ease";
  function paint() {
    layer.textContent = "";
    for (const r of Array.from(range.getClientRects())) {
      if (!r.width || !r.height) continue;
      const box = doc.createElement("div");
      box.style.cssText = "position:absolute;border-radius:3px;" + (staged
        ? "background:rgba(39,39,42,0.11);outline:1px dashed rgba(39,39,42,0.48)"
        : "background:rgba(234,179,8,0.28)");
      box.style.left = r.left + "px";
      box.style.top = r.top + "px";
      box.style.width = r.width + "px";
      box.style.height = r.height + "px";
      layer.appendChild(box);
    }
  }
  paint();
  doc.body.appendChild(layer);
  return { layer, paint };
}

export async function revealAnchorInEditor({ iframeWin, iframeDoc: doc, anchor, signal }: Frame & {
  anchor: NoteAnchor; signal?: AbortSignal;
}): Promise<boolean> {
  if (signal?.aborted) return false;
  flashes.get(doc)?.();
  const scope = new CleanupManager();
  try {
    let range: Range | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (signal?.aborted) return false;
      const root = doc.querySelector(".ProseMirror");
      range = root ? findAnchorRangeInDom(doc, root, anchor) : null;
      if (range) break;
      if (attempt < 5) await new Promise(resolve => env.setTimeout(resolve, 45));
    }
    if (!range || signal?.aborted) return false;
    let container = range.startContainer.parentElement;
    while (container && !(container.scrollHeight > container.clientHeight &&
      /auto|scroll/.test(iframeWin.getComputedStyle(container).overflowY))) container = container.parentElement;
    const scroller = container ?? doc.scrollingElement;
    if (scroller?.scrollBy && range.getBoundingClientRect) {
      const r = range.getBoundingClientRect();
      const top = r.top + r.height / 2 - (container?.getBoundingClientRect().top ?? 0) - scroller.clientHeight / 2;
      scroller.scrollBy(cloneForPm({ top, behavior: "smooth" } as ScrollToOptions, iframeWin));
    } else range.startContainer.parentElement?.scrollIntoView?.(true);
    const { layer, paint } = overlay(doc, range, false);
    scope.addDom(layer);
    const clear = () => scope.runAll();
    flashes.set(doc, clear);
    scope.add(() => flashes.delete(doc));
    if (signal) scope.addListener(signal, "abort", clear);
    scope.addListener(iframeWin, "scroll", paint, true);
    const fade = env.setTimeout(() => { layer.style.opacity = "0"; }, 900);
    const end = env.setTimeout(clear, 1800);
    scope.add(() => { env.clearTimeout(fade); env.clearTimeout(end); });
    return true;
  } catch { scope.runAll(); return false; }
}

export function createStagedHighlightController(iframeWin: Window, iframeDoc: Document, scope: CleanupManager) {
  let layer: HTMLElement | undefined;
  const clear = () => { layer?.remove(); layer = undefined; };
  scope.addListener(iframeWin, "scroll", clear, true);
  scope.add(clear);
  scope.add(() => flashes.get(iframeDoc)?.());
  return (snapshot: NoteSelectionSnapshot | null) => {
    clear();
    if (!snapshot) return;
    try {
      const range = locate(iframeDoc, snapshot);
      if (range) layer = overlay(iframeDoc, range, true).layer;
    } catch { /* Detached frame. */ }
  };
}
